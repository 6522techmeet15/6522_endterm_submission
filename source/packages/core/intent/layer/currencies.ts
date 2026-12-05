/**
 * Money other than US dollars, as people write it: ISO 4217 codes, the currencies' English names and their signs. A
 * number written with one of them is never ETH, a token or US dollars: the page asks for the amount in dollars or ETH
 * (intent/layer/usd.ts, OTHER_CURRENCY). One complete list, so no currency is handled because a test used it (#554).
 *
 * Left out: US dollars (lexicon.ts USD_WORDS), ISO's funds, metals and test codes, and codes and names that are
 * everyday English words ("all", "top", "try", "real", "won"), which would make ordinary words read as money.
 */

const CODES = `aed afn ang aoa ars aud awg azn bbd bdt bgn bhd bif bmd bnd brl bsd btn bwp byn bzd cad cdf chf clp cny crc
cve czk djf dkk dzd egp ern etb eur fjd fkp gbp ghs gip gmd gnf gtq gyd hkd hnl htg huf idr ils inr iqd irr isk jmd jod jpy
kes kgs khr kmf kpw krw kwd kyd kzt lak lbp lkr lrd lsl lyd mdl mga mkd mmk mnt mru mur mvr mwk mxn myr mzn nad ngn nio nok
npr nzd omr pab pgk php pkr pln pyg qar rsd rub rwf sar sbd scr sdg sek sgd shp sle srd ssp stn svc syp szl thb tjs tmt tnd
ttd twd tzs uah ugx uyu uzs ved ves vnd vuv wst xaf xcd xof xpf yer zar zmw zwg`;

const NAMES = `euro euros pound pounds sterling rupee rupees rs rs. yen yuan renminbi rmb peso pesos reais rand rands dirham dirhams
riyal riyals rial rials dinar dinars ruble rubles rouble roubles lira liras lire franc francs krona kronor krone kroner
zloty zlotys zlotych forint forints baht ringgit rupiah dong naira shilling shillings cedi cedis birr taka kyat lek leu lei
lev leva hryvnia hryvnias tenge manat lari dram kip riel tugrik kwacha pula metical ariary dalasi leone nakfa guarani
boliviano bolivianos soles cordoba cordobas quetzal quetzales lempira lempiras balboa gourde gourdes florin guilder
guilders dobra escudo escudos pataca ngultrum rufiyaa afghani afghanis toman`;

/** Signs written before or after a number ("₹500", "20€"). "$" is US dollars and is not here. */
export const FIAT_SIGNS = "€£₹¥₩₽₺₪₫₦₱฿₴₸₼₾₡₲₵₭₮₨";

const WORDS = new Set([...CODES.split(/\s+/), ...NAMES.split(/\s+/), ...FIAT_SIGNS]);

/** Whether a word or sign names money other than US dollars ("inr", "Rupees", "€"). */
export function isFiatWord(word: string): boolean {
  return WORDS.has(word.trim().toLowerCase());
}
