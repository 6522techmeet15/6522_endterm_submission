// ETHPS launcher: the program behind the ETHPS icon that the Windows, macOS and Linux installers add.
//
// It carries (next to itself) the release folder ETHPS/ that stage.mjs makes, and does one of two things:
//   - ETHPS is set up and its installed copy is this version or newer: run that copy's `ethps open`, which
//     starts ETHPS in the background (or finds it running) and opens the page.
//   - Otherwise (first run, or this launcher brings a newer version): run the release folder's setup, the
//     same one "Install ETHPS" runs from a downloaded zip. It installs the copy, keeps settings and opens
//     the setup page.
//
// The install logic itself stays in scripts/ethps; this only chooses and starts it. Paths come from
// packages/contracts/install/layout.json inside the release folder, the same file the scripts read.
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
)

type layout struct {
	Marker      string `json:"marker"`
	HomeEnv     string `json:"homeEnv"`
	HomeFolder  string `json:"homeFolder"`
	DataFolder  string `json:"dataFolder"`
	CurrentFile string `json:"currentFile"`
}

func main() {
	if err := run(); err != nil {
		fail(err.Error())
		os.Exit(1)
	}
}

func run() error {
	bundle, err := bundleDir()
	if err != nil {
		return err
	}
	var lay layout
	if err := readJSON(filepath.Join(bundle, "packages", "contracts", "install", "layout.json"), &lay); err != nil {
		return fmt.Errorf("the ETHPS files next to this program are incomplete (%v). Download the installer again", err)
	}
	bundleVersion := markerVersion(bundle, lay)
	home := ethpsHome(lay)

	if installed, ok := installedCopy(home, lay); ok && setUp(home, lay) && compareVersions(markerVersion(installed, lay), bundleVersion) >= 0 {
		return ethps(installed, false, "open")
	}

	source := bundle
	if runtime.GOOS != "windows" {
		// The AppImage's folder disappears when this program exits and an app bundle should stay unchanged,
		// so setup runs from a copy, like a zip unpacked in Downloads.
		source = filepath.Join(home, "installer", bundleVersion, "ETHPS")
		if markerVersion(source, lay) != bundleVersion || bundleVersion == "" {
			if err := copyTree(bundle, source); err != nil {
				return fmt.Errorf("could not copy the ETHPS files to %s: %v", source, err)
			}
		}
	}
	return ethps(source, true, "setup-page")
}

// bundleDir is the release folder this launcher carries.
func bundleDir() (string, error) {
	if dir := os.Getenv("APPDIR"); dir != "" { // inside the AppImage
		return filepath.Join(dir, "ETHPS"), nil
	}
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	exe, _ = filepath.EvalSymlinks(exe)
	dir := filepath.Dir(exe)
	for _, c := range []string{
		filepath.Join(dir, "ETHPS"),                    // Windows: next to ETHPS.exe
		filepath.Join(dir, "..", "Resources", "ETHPS"), // macOS: ETHPS.app/Contents/MacOS/ETHPS
	} {
		if st, err := os.Stat(c); err == nil && st.IsDir() {
			return filepath.Clean(c), nil
		}
	}
	return "", fmt.Errorf("the ETHPS folder was not found next to %s. Download the installer again", exe)
}

func ethpsHome(lay layout) string {
	if h := strings.TrimSpace(os.Getenv(lay.HomeEnv)); h != "" {
		return h
	}
	if runtime.GOOS == "windows" {
		base := os.Getenv("LOCALAPPDATA")
		if base == "" {
			u, _ := os.UserHomeDir()
			base = filepath.Join(u, "AppData", "Local")
		}
		return filepath.Join(base, lay.HomeFolder)
	}
	u, _ := os.UserHomeDir()
	return filepath.Join(u, ".local", "share", lay.HomeFolder)
}

// installedCopy is the folder of the installed version (current.json), when it is still there.
func installedCopy(home string, lay layout) (string, bool) {
	var cur struct {
		Path string `json:"path"`
	}
	if readJSON(filepath.Join(home, lay.CurrentFile), &cur) != nil || cur.Path == "" {
		return "", false
	}
	if _, err := os.Stat(filepath.Join(cur.Path, lay.Marker)); err != nil {
		return "", false
	}
	return cur.Path, true
}

// setUp: setup finished at least once (it saves the profile last), so `ethps open` has something to start.
func setUp(home string, lay layout) bool {
	data := filepath.Join(home, lay.DataFolder)
	if d := strings.TrimSpace(os.Getenv("ETHPS_DATA_DIR")); d != "" {
		data = d
	}
	_, err := os.Stat(filepath.Join(data, ".ethps-local", "profile.json"))
	return err == nil
}

func markerVersion(dir string, lay layout) string {
	var m struct {
		Version string `json:"version"`
	}
	if readJSON(filepath.Join(dir, lay.Marker), &m) != nil {
		return ""
	}
	return m.Version
}

func compareVersions(a, b string) int {
	pa, pb := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < 3; i++ {
		var x, y int
		if i < len(pa) {
			x, _ = strconv.Atoi(pa[i])
		}
		if i < len(pb) {
			y, _ = strconv.Atoi(pb[i])
		}
		if x != y {
			if x < y {
				return -1
			}
			return 1
		}
	}
	return 0
}

func readJSON(path string, v any) error {
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return json.Unmarshal(b, v)
}

// copyTree copies dir to dest (replacing it), keeping executable bits.
func copyTree(dir, dest string) error {
	tmp := dest + ".partial"
	_ = os.RemoveAll(tmp)
	err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(dir, path)
		target := filepath.Join(tmp, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		mode := os.FileMode(0o644)
		if info.Mode()&0o111 != 0 {
			mode = 0o755
		}
		in, err := os.Open(path)
		if err != nil {
			return err
		}
		defer in.Close()
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
		if err != nil {
			return err
		}
		if _, err := io.Copy(out, in); err != nil {
			out.Close()
			return err
		}
		return out.Close()
	})
	if err != nil {
		_ = os.RemoveAll(tmp)
		return err
	}
	_ = os.RemoveAll(dest)
	return os.Rename(tmp, dest)
}
