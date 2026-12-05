// pictures.wasm (#171): reads the words in one picture or one drawn PDF page, inside wasmtime (WASI
// preview 1: no network, no files but the read-only OCR data at /tessdata, no environment).
//
// stdin  "PIC3", u8 kind (1 JPEG, 2 PNG, 3 GREY), u32 width, u32 height (GREY only, else 0),
//        u32 dpi (0 = unknown: Tesseract is told 300), u32 size, bytes[size]
//        (GREY bytes are width*height 8-bit pixels, row-major, no padding)
// stdout "OUT2", u32 width, u32 height, u32 n_words, then per word
//        u32 x0, y0, x1, y1; u8 conf (0-100); u32 line; u32 lx0, ly0, lx1, ly1; u16 len; utf8[len]
//        (the word's box, the index of its text line and that line's box, in pixels from the
//        top-left corner), then grey[width * height]
// exit   0 on success; anything else means the picture was not read.
//
// Decoding is Wuffs (memory-safe by construction), JPEG and PNG only; a PNG's own alpha is blended
// onto white, so a see-through pixel is white whatever colour it holds. The host decides what is
// visible from the grey pixels and the word boxes: this program only reads. All little-endian.

#define WUFFS_IMPLEMENTATION
#define WUFFS_CONFIG__MODULES
#define WUFFS_CONFIG__MODULE__AUX__BASE
#define WUFFS_CONFIG__MODULE__AUX__IMAGE
#define WUFFS_CONFIG__MODULE__BASE
#define WUFFS_CONFIG__MODULE__ADLER32
#define WUFFS_CONFIG__MODULE__CRC32
#define WUFFS_CONFIG__MODULE__DEFLATE
#define WUFFS_CONFIG__MODULE__ZLIB
#define WUFFS_CONFIG__MODULE__PNG
#define WUFFS_CONFIG__MODULE__JPEG
#include "wuffs-v0.4.c"

#include <tesseract/baseapi.h>
#include <tesseract/resultiterator.h>

#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <memory>
#include <string>
#include <vector>

extern "C" int mkstemp(char *) { return -1; }  // Leptonica's temp files: never used here
extern "C" int system(const char *) { return -1; }  // Leptonica can run programs: never here

namespace {

constexpr uint64_t kMaxPixels = 25'000'000;
constexpr uint32_t kMaxInput = 16 * 1024 * 1024;
constexpr uint32_t kMaxWords = 20'000;
constexpr size_t kMaxWordText = 200'000;
constexpr uint32_t kMaxDpi = 2400;

std::vector<uint8_t> ReadAll() {
  std::vector<uint8_t> out;
  uint8_t buf[65536];
  size_t n;
  while ((n = fread(buf, 1, sizeof buf, stdin)) > 0) {
    if (out.size() + n > kMaxInput + 4096) return {};
    out.insert(out.end(), buf, buf + n);
  }
  return out;
}

struct Reader {
  const std::vector<uint8_t> &b;
  size_t at = 0;
  bool ok = true;
  void Take(void *dst, size_t n) {
    if (!ok || b.size() - at < n) { ok = false; return; }
    memcpy(dst, b.data() + at, n);
    at += n;
  }
  uint32_t U32() { uint32_t v = 0; Take(&v, 4); return v; }
};

// Only the format the job names (JPEG or PNG); a pixel cap checked before the pixels are allocated.
class Callbacks : public wuffs_aux::DecodeImageCallbacks {
 public:
  explicit Callbacks(uint32_t fourcc) : fourcc_(fourcc) {}
  wuffs_base__image_decoder::unique_ptr SelectDecoder(uint32_t fourcc, wuffs_base__slice_u8 prefix_data,
                                                     bool prefix_closed) override {
    if (fourcc != fourcc_) return wuffs_base__image_decoder::unique_ptr(nullptr);
    return wuffs_aux::DecodeImageCallbacks::SelectDecoder(fourcc, prefix_data, prefix_closed);
  }
  wuffs_base__pixel_format SelectPixfmt(const wuffs_base__image_config &) override {
    return wuffs_base__make_pixel_format(WUFFS_BASE__PIXEL_FORMAT__BGRA_NONPREMUL);
  }
  AllocPixbufResult AllocPixbuf(const wuffs_base__image_config &config, bool allow_uninitialized) override {
    uint64_t w = config.pixcfg.width(), h = config.pixcfg.height();
    if (w == 0 || h == 0 || w * h > kMaxPixels) return AllocPixbufResult("too large");
    return wuffs_aux::DecodeImageCallbacks::AllocPixbuf(config, allow_uninitialized);
  }

 private:
  uint32_t fourcc_;
};

// A JPEG or PNG as grey on white (colour with its own alpha, non-premultiplied BGRA); false if it
// does not decode.
bool Decode(uint8_t kind, const uint8_t *data, uint32_t size, uint32_t &w, uint32_t &h, std::vector<uint8_t> &grey) {
  Callbacks callbacks(kind == 1 ? WUFFS_BASE__FOURCC__JPEG : WUFFS_BASE__FOURCC__PNG);
  wuffs_aux::sync_io::MemoryInput input(data, size);
  wuffs_aux::DecodeImageResult image = wuffs_aux::DecodeImage(callbacks, input);
  if (!image.error_message.empty()) return false;
  w = image.pixbuf.pixcfg.width();
  h = image.pixbuf.pixcfg.height();
  grey.assign(static_cast<size_t>(w) * h, 255);
  wuffs_base__table_u8 bgra = image.pixbuf.plane(0);
  for (uint32_t y = 0; y < h; ++y) {
    const uint8_t *p = bgra.ptr + y * bgra.stride;
    for (uint32_t x = 0; x < w; ++x, p += 4) {
      const uint32_t luma = (p[2] * 299u + p[1] * 587u + p[0] * 114u + 500u) / 1000u, a = p[3];
      grey[static_cast<size_t>(y) * w + x] = static_cast<uint8_t>((luma * a + 255u * (255u - a) + 127u) / 255u);
    }
  }
  return true;
}

void Put32(std::string &out, uint32_t v) { out.append(reinterpret_cast<const char *>(&v), 4); }
void Put16(std::string &out, uint16_t v) { out.append(reinterpret_cast<const char *>(&v), 2); }

}  // namespace

int main() {
  std::vector<uint8_t> in = ReadAll();
  Reader r{in};
  char magic[4];
  r.Take(magic, 4);
  uint8_t kind = 0;
  r.Take(&kind, 1);
  const uint32_t gw = r.U32(), gh = r.U32(), dpi = r.U32(), size = r.U32();
  if (!r.ok || memcmp(magic, "PIC3", 4) != 0 || kind < 1 || kind > 3 || dpi > kMaxDpi) return 2;
  if (size > kMaxInput || in.size() - r.at != size) return 2;
  const uint8_t *data = in.data() + r.at;

  uint32_t w = 0, h = 0;
  std::vector<uint8_t> grey;
  if (kind == 3) {
    if (gw == 0 || gh == 0 || static_cast<uint64_t>(gw) * gh > kMaxPixels) return 2;
    if (static_cast<uint64_t>(gw) * gh != size) return 2;
    w = gw;
    h = gh;
    grey.assign(data, data + size);
  } else {
    if (gw != 0 || gh != 0) return 2;
    if (!Decode(kind, data, size, w, h, grey)) return 3;
  }
  std::vector<uint8_t>().swap(in);  // the input is not needed any more

  tesseract::TessBaseAPI api;
  if (api.Init("/tessdata", "eng", tesseract::OEM_LSTM_ONLY) != 0) return 5;
  api.SetImage(grey.data(), w, h, 1, w);
  api.SetSourceResolution(dpi ? dpi : 300);
  if (api.Recognize(nullptr) != 0) return 4;

  std::string words;
  uint32_t n_words = 0, line = 0;
  size_t text_bytes = 0;
  bool first_line = true;
  int lx0 = 0, ly0 = 0, lx1 = 0, ly1 = 0;
  std::unique_ptr<tesseract::ResultIterator> it(api.GetIterator());
  if (it) {
    do {
      if (it->IsAtBeginningOf(tesseract::RIL_TEXTLINE)) {
        if (!first_line) ++line;
        first_line = false;
        if (!it->BoundingBox(tesseract::RIL_TEXTLINE, &lx0, &ly0, &lx1, &ly1)) lx0 = ly0 = lx1 = ly1 = 0;
      }
      if (it->Empty(tesseract::RIL_WORD)) continue;
      std::unique_ptr<char[]> text(it->GetUTF8Text(tesseract::RIL_WORD));
      int x0, y0, x1, y1;
      if (!text || !*text.get() || !it->BoundingBox(tesseract::RIL_WORD, &x0, &y0, &x1, &y1)) continue;
      const size_t len = strlen(text.get());
      if (len > 0xffff) return 6;
      if (++n_words > kMaxWords || (text_bytes += len) > kMaxWordText) return 6;
      const float conf = std::clamp(it->Confidence(tesseract::RIL_WORD), 0.0f, 100.0f);
      Put32(words, x0);
      Put32(words, y0);
      Put32(words, x1);
      Put32(words, y1);
      words.push_back(static_cast<char>(static_cast<uint8_t>(conf + 0.5f)));
      Put32(words, line);
      Put32(words, lx0);
      Put32(words, ly0);
      Put32(words, lx1);
      Put32(words, ly1);
      Put16(words, static_cast<uint16_t>(len));
      words.append(text.get(), len);
    } while (it->Next(tesseract::RIL_WORD));
  }
  it.reset();
  api.End();

  std::string out = "OUT2";
  Put32(out, w);
  Put32(out, h);
  Put32(out, n_words);
  fwrite(out.data(), 1, out.size(), stdout);
  fwrite(words.data(), 1, words.size(), stdout);
  fwrite(grey.data(), 1, grey.size(), stdout);
  return fflush(stdout) == 0 ? 0 : 7;
}
