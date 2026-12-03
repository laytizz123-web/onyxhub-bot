"use strict";

/*
  AZARI: single-file Discord bot, Litecoin middleman (escrow) inside tickets.

  SETUP (Windows, in a new empty folder that contains only this file):
    npm init -y
    npm install discord.js dotenv bitcoinjs-lib@6 bip32@4 bip39@3 tiny-secp256k1@2
    node vxmp-mm.js new-seed          -> prints MM_SEED=... (back the 12 words up OFFLINE)
    create a file named .env next to this one:
        DISCORD_TOKEN=...   CLIENT_ID=...   GUILD_ID=...   MM_SEED=...
        optional: MM_STAFF_ROLE_ID  MM_CATEGORY_ID  MM_LOG_CHANNEL_ID  MM_CONFIRMATIONS  MM_MIN_LTC
    node vxmp-mm.js                   -> starts the bot; type /panel in the channel you want
*/

require("dotenv").config({ override: true, quiet: true }); // the .env wins over variables already set on the PC

/* =====================================================
   PART 1: LITECOIN ESCROW ENGINE
===================================================== */
/*
  LITECOIN MIDDLEMAN (escrow) for Discord
  ---------------------------------------
  Node 18+ / discord.js v14 / bitcoinjs-lib v6.

  Flow (everything happens inside a ticket opened with the button of a panel; the person first picks French or English,
  then the range of the amount of the deal (0-25, 25-50...), and the whole ticket stays in that language):
    1. The person who opened the ticket adds the person he trades with (@mention or ID)
    2. Each person picks a role: LTC sender or LTC receiver
    3. The sender enters the amount, the receiver confirms it
    4. The bot gives a deposit address (one per deal, derived from MM_SEED)
       and watches the blockchain until the payment has enough confirmations
    5. The receiver delivers the item/service
    6. The sender clicks "Release" once he got it
    7. The receiver gives his LTC address, the bot sends the funds (minus the network fee)

  Staff can freeze a deal (dispute), force a release, or refund the sender.

  Setup (.env):
    MM_SEED=twelve word mnemonic ...       required, run `node middleman.js new-seed` to make one
    MM_CONFIRMATIONS=2                     confirmations needed (default 2)
    MM_MIN_LTC=0.0001                      smallest deal accepted (about 0.005 USD)
    MM_QR=off                              hide the QR code of the deposit address (default: shown)
    MM_PAYPAL_EMAIL=you@example.com        optional: first PayPal account. Accounts are managed in Discord with /paypal
                                           (add, change, remove, set present / absent), up to 4
    MM_PAYPAL_CURRENCY=USD                 USD or EUR (the currency of your PayPal account)
    MM_PAYPAL_MIN=1                        smallest PayPal deal, in that currency
    MM_PAYPAL_NOTE=text                    extra line shown to the payer (for example "Send as Friends & Family")
    MM_TIERS=0-25,25-50,50-100,100-250,250-500,500-1000,1000-2500,2500+
                                           the FIRST list of amount ranges offered before a ticket opens (min-max, or min+
                                           for "and more"). Afterwards the ranges live in Discord: /tiers lets an
                                           administrator add, edit, remove them and give each one a staff role.
                                           The amount typed in the ticket must fit its range. "off" starts without ranges
    MM_TIER_CURRENCY=USD                   USD or EUR, the currency of those ranges
    TOOLS=off                              switch the multitools off (levels, moderation, welcome, roles, fun, logs, security)
    TOOLS_LANG=fr                          fr (default) or en: language of the multitools
    (multitools need "Message Content Intent" and "Server Members Intent" switched on in the Developer Portal, Bot tab)
    MM_STAFF_ROLE_ID=...                   sees and handles EVERY ticket (a range role only sees the tickets of its range)
    MM_CATEGORY_ID=...                     category where the deal channels are created (optional)
    LTC_API_URL=https://litecoinspace.org/api    Esplora-compatible API (default)
    LTC_EXPLORER_TX_URL=https://litecoinspace.org/tx/
    MM_POLL_SECONDS=30  MM_MIN_FEE_RATE=2

  SECURITY: MM_SEED controls every deposit address. Keep it out of git, keep the host private, and do
  not leave large amounts on it: it is a hot wallet. Back the seed up offline.
*/
const middleman = (() => {

  const fs = require("fs");
  const path = require("path");
  const bitcoin = require("bitcoinjs-lib");
  const ecc = require("tiny-secp256k1");
  const { BIP32Factory } = require("bip32");
  const bip39 = require("bip39");
  const {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    MessageFlags,
    ModalBuilder,
    PermissionFlagsBits,
    RoleSelectMenuBuilder,
    UserSelectMenuBuilder,
    StringSelectMenuBuilder,
    TextInputBuilder,
    TextInputStyle,
  } = require("discord.js");

  bitcoin.initEccLib(ecc);
  const bip32 = BIP32Factory(ecc);

  /* =====================================================
     CONFIG
  ===================================================== */

  const LITECOIN = {
    messagePrefix: "\x19Litecoin Signed Message:\n",
    bech32: "ltc",
    bip32: { public: 0x019da462, private: 0x019d9cfe },
    pubKeyHash: 0x30,
    scriptHash: 0x32,
    wif: 0xb0,
  };

  const SAT_PER_LTC = 100000000;
  const DUST_SAT = 1000;
  const MAX_FEE_SHARE = 0.1; // refuse to send when the fee would eat more than 10% of the funds

  function ltcToSat(text) {
    const clean = String(text ?? "").trim().replace(",", ".");
    if (!/^\d{1,8}(\.\d{1,8})?$/.test(clean)) return null;
    const [whole, frac = ""] = clean.split(".");
    return Number(whole) * SAT_PER_LTC + Number(frac.padEnd(8, "0"));
  }

  function satToLtc(sat) {
    return (sat / SAT_PER_LTC).toFixed(8).replace(/0+$/, "").replace(/\.$/, ".0");
  }

  /* MM_SEED may have been pasted on several lines in the .env: join the lines that follow it. */
  function readSeed() {
    const fromEnv = process.env.MM_SEED || "";
    try {
      const lines = fs.readFileSync(path.join(process.cwd(), ".env"), "utf8").replace(/^\uFEFF/, "").split(/\r?\n/);
      const i = lines.findIndex((l) => /^\s*MM_SEED\s*=/.test(l));
      if (i < 0) return fromEnv;
      let text = lines[i].replace(/^\s*MM_SEED\s*=/, "");
      for (let j = i + 1; j < lines.length; j++) {
        const line = lines[j];
        if (!line.trim() || /^\s*#/.test(line) || /^\s*[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line)) break;
        text += " " + line;
      }
      return text;
    } catch {
      return fromEnv;
    }
  }

  /* "0-25,25-50,500+"  ->  [{ min, max }]   (max is null for "and more"). "off" gives no ranges at all. */
  function parseTiers(text) {
    const raw = String(text ?? "0-25,25-50,50-100,100-250,250-500,500-1000,1000-2500,2500+").trim();
    if (/^(off|none|no|false)$/i.test(raw)) return [];
    const out = [];
    for (const part of raw.split(",")) {
      const m = part.trim().match(/^(\d+(?:\.\d+)?)\s*(?:-\s*(\d+(?:\.\d+)?)|(\+))$/);
      if (!m) continue;
      const min = Number(m[1]);
      const max = m[3] ? null : Number(m[2]);
      if (max !== null && max <= min) continue;
      out.push({ min, max });
    }
    if (!out.length && text !== undefined) return parseTiers(undefined); // nothing valid: back to the defaults
    return out.slice(0, 25);
  }

  const cfg = {
    seed: readSeed().replace(/["'`]/g, " ").replace(/\s+/g, " ").trim().toLowerCase(),
    apiUrl: (process.env.LTC_API_URL || "https://litecoinspace.org/api").replace(/\/+$/, ""),
    explorerTx: process.env.LTC_EXPLORER_TX_URL || "https://litecoinspace.org/tx/",
    confirmations: Math.max(1, Number(process.env.MM_CONFIRMATIONS) || 2),
    pollMs: Math.max(10, Number(process.env.MM_POLL_SECONDS) || 30) * 1000,
    minFeeRate: Math.max(1, Number(process.env.MM_MIN_FEE_RATE) || 2),
    minSat: ltcToSat(process.env.MM_MIN_LTC || "0.0001") || 10000,
    categoryId: process.env.MM_CATEGORY_ID || "",
    qr: String(process.env.MM_QR || "on").toLowerCase() !== "off", // QR code of the deposit address (image made by api.qrserver.com)
    paypalEmail: (process.env.MM_PAYPAL_EMAIL || "").trim(),
    paypalCurrency: String(process.env.MM_PAYPAL_CURRENCY || "USD").trim().toUpperCase() === "EUR" ? "EUR" : "USD",
    paypalMinCents: Math.round((Number(process.env.MM_PAYPAL_MIN) || 1) * 100),
    paypalNote: (process.env.MM_PAYPAL_NOTE || "").trim(),
    tiersEnv: process.env.MM_TIERS,
    tierCurrency: String(process.env.MM_TIER_CURRENCY || "USD").trim().toUpperCase() === "EUR" ? "EUR" : "USD",
  };

  const DATA_FILE = path.join(process.env.DATA_DIR || __dirname, "middleman.json");

  /* =====================================================
     WALLET (HD, BIP84, coin type 2 = Litecoin)
  ===================================================== */

  let root = null;

  function initWallet() {
    if (!bip39.validateMnemonic(cfg.seed)) {
      const words = cfg.seed ? cfg.seed.split(" ").length : 0;
      throw new Error(`MM_SEED is not valid (${words} word(s) found, it must be the 12 words from "new-seed", on one line, spelled exactly).`);
    }
    root = bip32.fromSeed(bip39.mnemonicToSeedSync(cfg.seed), LITECOIN);
  }

  function deriveNode(index) {
    return root.derivePath(`m/84'/2'/0'/0/${index}`);
  }

  function addressOf(index) {
    const node = deriveNode(index);
    return bitcoin.payments.p2wpkh({ pubkey: node.publicKey, network: LITECOIN }).address;
  }

  function isValidLtcAddress(address) {
    try {
      bitcoin.address.toOutputScript(String(address).trim(), LITECOIN);
      return true;
    } catch {
      return false;
    }
  }

  /* =====================================================
     BLOCKCHAIN API (Esplora compatible)
  ===================================================== */

  async function api(pathname, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch(cfg.apiUrl + pathname, { ...options, signal: controller.signal });
      const text = await res.text();
      if (!res.ok) throw new Error(`Blockchain API ${res.status}: ${text.slice(0, 200)}`);
      return text;
    } finally {
      clearTimeout(timer);
    }
  }

  const apiJson = async (pathname) => JSON.parse(await api(pathname));

  /* ---------- amounts typed as money: "0.01$", "$5", "5 usd", "5€", "5 eur" (or plain LTC: "0.25", "0.25 ltc") ---------- */

  async function fetchJson(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch(url, { signal: controller.signal, headers: { Accept: "application/json" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  let priceCache = { at: 0, usd: 0, eur: 0 };

  /* Current LTC price in USD and EUR (cached 60 s). Two public sources, no key needed. */
  async function getLtcPrice() {
    if (priceCache.usd && Date.now() - priceCache.at < 60000) return priceCache;
    const sources = [
      async () => {
        const [usd, eur] = await Promise.all(
          ["USD", "EUR"].map(async (c) => Number((await fetchJson(`https://api.coinbase.com/v2/prices/LTC-${c}/spot`)).data.amount))
        );
        return { usd, eur };
      },
      async () => {
        const j = await fetchJson("https://api.coingecko.com/api/v3/simple/price?ids=litecoin&vs_currencies=usd,eur");
        return { usd: Number(j.litecoin.usd), eur: Number(j.litecoin.eur) };
      },
    ];
    let lastError = null;
    for (const source of sources) {
      try {
        const price = await source();
        const ok = (n) => Number.isFinite(n) && n > 1 && n < 100000; // sanity check
        if (ok(price.usd) && ok(price.eur)) {
          priceCache = { at: Date.now(), ...price };
          return priceCache;
        }
        lastError = new Error("implausible price");
      } catch (error) {
        lastError = error;
      }
    }
    throw new Error(`Could not get the LTC price (${lastError?.message || "unknown error"}).`);
  }

  /* "0.25" / "0.25 ltc" -> LTC; "0.01$" "$0.01" "0.01 usd" -> dollars; "0.01€" "0.01 eur" -> euros. */
  function parseAmountInput(text) {
    const raw = String(text || "").trim().toLowerCase().replace(",", ".");
    const number = raw.match(/\d+(?:\.\d+)?/)?.[0];
    if (!number) return null;
    const rest = raw.replace(number, "").replace(/\s+/g, "");
    if (/^(\$|usd|dollars?)?$/.test(rest) && /[$]|usd|dollar/.test(rest)) return { kind: "USD", value: number };
    if (/^(€|eur|euros?)$/.test(rest)) return { kind: "EUR", value: number };
    if (/^(ltc)?$/.test(rest)) return { kind: "LTC", value: number, bare: rest === "" };
    return null;
  }

  /* Returns { sat, quote } where quote describes the conversion (null for plain LTC), or { error }. */
  async function resolveAmount(text, deal) {
    const parsed = parseAmountInput(text);
    if (!parsed) return { error: tr(deal, "Invalid amount. Examples: `0.25` (LTC), `5$` (dollars), `5€` (euros).", "Montant invalide. Exemples : `0.25` (LTC), `5$` (dollars), `5€` (euros).") };

    if (parsed.kind === "LTC") {
      const sat = ltcToSat(parsed.value);
      if (!sat) return { error: tr(deal, "Invalid amount. Use at most 8 decimals, for example `0.25`.", "Montant invalide. Utilise 8 décimales au maximum, par exemple `0.25`.") };
      const prices = await getLtcPrice().catch(() => null);
      return { sat, quote: prices ? { fiat: (sat / SAT_PER_LTC) * prices.usd, currency: "USD", price: prices.usd, indicative: true } : null };
    }

    const fiat = Number(parsed.value);
    if (!(fiat > 0) || fiat > 1000000) return { error: tr(deal, "Invalid amount.", "Montant invalide.") };
    let prices;
    try {
      prices = await getLtcPrice();
    } catch (error) {
      if (isFr(deal)) return { error: "Impossible d'obtenir le cours du LTC pour l'instant. Réessaie dans un instant." };
      throw error;
    }
    const price = parsed.kind === "USD" ? prices.usd : prices.eur;
    return { sat: Math.round((fiat / price) * SAT_PER_LTC), quote: { fiat, currency: parsed.kind, price } };
  }

  const fmtMoney = (n) => (n >= 1 ? n.toFixed(2) : n >= 0.0001 ? Number(n.toFixed(4)).toString() : Number(n.toPrecision(2)).toString());
  const quoteText = (q) =>
    !q ? "" : q.indicative
      ? `≈ ${fmtMoney(q.fiat)} ${q.currency} (1 LTC = ${q.price} ${q.currency})`
      : `≈ ${q.fiat} ${q.currency} (1 LTC = ${q.price} ${q.currency})`;

  async function getTipHeight() {
    const height = parseInt(await api("/blocks/tip/height"), 10);
    if (!Number.isFinite(height)) throw new Error("Blockchain API returned an invalid block height.");
    return height;
  }

  async function getUtxos(address) {
    const utxos = await apiJson(`/address/${address}/utxo`);
    if (!Array.isArray(utxos)) throw new Error("Blockchain API returned an invalid UTXO list.");
    return utxos.map((u) => ({
      txid: String(u.txid),
      vout: Number(u.vout),
      value: Number(u.value),
      confirmed: Boolean(u.status?.confirmed),
      height: Number(u.status?.block_height) || 0,
    }));
  }

  async function getFeeRate() {
    try {
      const fees = await apiJson("/v1/fees/recommended");
      const rate = Number(fees.halfHourFee || fees.fastestFee || fees.hourFee);
      if (Number.isFinite(rate) && rate > 0) return Math.max(rate, cfg.minFeeRate);
    } catch {
      // fall back to the configured minimum
    }
    return cfg.minFeeRate;
  }

  async function broadcast(hex) {
    const txid = (await api("/tx", { method: "POST", body: hex, headers: { "Content-Type": "text/plain" } })).trim();
    if (!/^[0-9a-f]{64}$/i.test(txid)) throw new Error(`Unexpected broadcast answer: ${txid.slice(0, 120)}`);
    return txid;
  }

  function confirmationsOf(utxo, tip) {
    return utxo.confirmed && utxo.height ? Math.max(0, tip - utxo.height + 1) : 0;
  }

  /* =====================================================
     TRANSACTION BUILDING
  ===================================================== */

  /* Sweep every given UTXO of one derived address to `toAddress` (the fee comes out of the amount). */
  function buildSweepTx({ index, utxos, toAddress, feeRate }) {
    if (!utxos.length) throw new Error("No funds to send.");
    const node = deriveNode(index);
    const own = bitcoin.payments.p2wpkh({ pubkey: node.publicKey, network: LITECOIN });
    const total = utxos.reduce((sum, u) => sum + u.value, 0);

    const vsize = Math.ceil(10.5 + 68 * utxos.length + 34); // 34 = biggest standard output
    const fee = Math.ceil(vsize * feeRate);
    const outValue = total - fee;

    if (fee > total * MAX_FEE_SHARE) throw new Error(`Network fee too high (${fee} sat on ${total} sat). Try again later.`);
    if (outValue < DUST_SAT) throw new Error("The amount is too small to be sent after the network fee.");

    const psbt = new bitcoin.Psbt({ network: LITECOIN });
    for (const u of utxos) {
      psbt.addInput({ hash: u.txid, index: u.vout, witnessUtxo: { script: own.output, value: u.value } });
    }
    psbt.addOutput({ script: bitcoin.address.toOutputScript(toAddress, LITECOIN), value: outValue });
    psbt.signAllInputs(node);
    if (!psbt.validateSignaturesOfAllInputs((pubkey, hash, sig) => ecc.verify(hash, pubkey, sig))) {
      throw new Error("Signature check failed.");
    }
    psbt.finalizeAllInputs();
    const tx = psbt.extractTransaction();
    return { hex: tx.toHex(), txid: tx.getId(), fee, outValue, total };
  }

  /* =====================================================
     STORAGE
  ===================================================== */

  let store = { nextIndex: 0, nextDeal: 1, walletCheck: "", deals: {}, paypal: [], nextPaypal: 1, tiers: [], nextTier: 1, tiersReady: false, access: [], stats: {} };

  function loadStore() {
    try {
      store = { ...store, ...JSON.parse(fs.readFileSync(DATA_FILE, "utf8")) };
    } catch (error) {
      if (error.code !== "ENOENT") throw new Error(`Could not read ${DATA_FILE}: ${error.message}`);
    }
    const check = addressOf(0);
    if (store.walletCheck && store.walletCheck !== check) {
      throw new Error("MM_SEED does not match the wallet used by the saved deals (middleman.json). Refusing to start.");
    }
    store.walletCheck = check;
    saveStore();
  }

  function saveStore() {
    const tmp = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
    fs.renameSync(tmp, DATA_FILE);
  }

  const locks = new Map();
  function withLock(key, fn) {
    const previous = locks.get(key) || Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    locks.set(key, next);
    next.finally(() => locks.get(key) === next && locks.delete(key)).catch(() => {});
    return next;
  }

  /* =====================================================
     DISCORD
  ===================================================== */

  let client = null;
  let options = { staffRoleId: "", ownerRoleId: "", logChannelId: "" };
  let enabled = false;
  let timer = null;

  const COLORS = { info: 0x5865f2, wait: 0xfaa61a, ok: 0x2ecc71, bad: 0xed4245, grey: 0x747f8d };
  const ephemeral = MessageFlags.Ephemeral;

  const STATE_TEXT = {
    partner: "Add the person you trade with",
    roles: "Both people choose a role",
    amount: "The sender enters the amount",
    amount_confirm: "The receiver confirms the amount",
    awaiting_payment: "Waiting for the LTC payment",
    confirming: "Payment detected, waiting for confirmations",
    funded: "Funds secured: deliver, then the sender releases",
    released: "Released: the receiver enters his LTC address",
    paying: "Sending the funds...",
    done: "Completed",
    refunded: "Refunded to the sender",
    cancelled: "Cancelled",
  };
  const FINAL = new Set(["done", "refunded", "cancelled"]);

  /* ---------- language: every ticket is entirely in English or in French ---------- */
  const isFr = (deal) => deal?.lang === "fr";
  /* PayPal deals never talk about Litecoin: the LTC wording of shared texts becomes payer / seller. */
  const noLtc = (text, fr) =>
    (fr
      ? text.replace(/l'expéditeur des LTC/g, "le payeur").replace(/le destinataire des LTC/g, "le vendeur").replace(/destinataire des LTC/g, "vendeur").replace(/expéditeur des LTC/g, "payeur")
      : text.replace(/the LTC sender/g, "the payer").replace(/the LTC receiver/g, "the seller").replace(/LTC sender/g, "payer").replace(/LTC receiver/g, "seller"));
  const tr = (deal, en, fr) => {
    const text = isFr(deal) ? fr : en;
    return deal?.method === "paypal" && typeof text === "string" ? noLtc(text, isFr(deal)) : text;
  };
  const frozenLine = (deal) => tr(deal, "🧊  **FROZEN**: a dispute is open, staff will decide.", "🧊  **GELÉ** : un litige est ouvert, le staff va décider.");

  const mention = (id) => (id ? `<@${id}>` : "—");
  const txLink = (txid) => `[${txid.slice(0, 12)}…](${cfg.explorerTx}${txid})`;
  const isParticipant = (deal, id) => id === deal.userA || id === deal.userB;

  /* ---------- PayPal (manual mode): the bot guides the steps, staff checks PayPal and sends the money ---------- */
  const isPaypal = (deal) => deal.method === "paypal";
  const CUR = { USD: "$", EUR: "€" };
  const fmtFiat = (cents, currency) => `${CUR[currency] || ""}${(cents / 100).toFixed(2)} ${currency}`;
  const words = (deal) =>
    isPaypal(deal)
      ? { sender: tr(deal, "Payer", "Payeur"), receiver: tr(deal, "Seller", "Vendeur") }
      : { sender: tr(deal, "Sender", "Expéditeur"), receiver: tr(deal, "Receiver", "Destinataire") };
  const makeRef = (deal) => `MM${deal.n}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  /* "5", "5.50", "5$", "$5", "5 usd", "5€", "5 eur"  ->  { cents } in the PayPal currency, or { error } */
  function parseFiatCents(text, deal, chosen) {
    const want = chosen === "EUR" || chosen === "USD" ? chosen : cfg.paypalCurrency;
    let raw = String(text || "").trim().toLowerCase().replace(",", ".").replace(/\s+/g, "");
    let currency = want;
    if (/\$|usd|dollars?/.test(raw)) {
      currency = "USD";
      raw = raw.replace(/\$|usd|dollars?/g, "");
    } else if (/€|eur|euros?/.test(raw)) {
      currency = "EUR";
      raw = raw.replace(/€|eur|euros?/g, "");
    }
    const example = `\`5${CUR[want]}\``;
    if (!/^\d+(\.\d{1,2})?$/.test(raw)) return { error: tr(deal, `Invalid amount. Example: ${example}.`, `Montant invalide. Exemple : ${example}.`) };
    if (currency !== want) {
      return { error: tr(deal, `You chose ${want}. Type for example ${example}, or press the amount button again to choose the other currency.`, `Tu as choisi ${want}. Écris par exemple ${example}, ou rappuie sur le bouton du montant pour choisir l'autre devise.`) };
    }
    const cents = Math.round(Number(raw) * 100);
    if (!(cents > 0) || cents > 100000000) return { error: tr(deal, "Invalid amount.", "Montant invalide.") };
    return { cents, currency };
  }

  const amountText = (deal) =>
    isPaypal(deal)
      ? deal.amountCents ? `**${fmtFiat(deal.amountCents, deal.currency)}**` : tr(deal, "*not set yet*", "*pas encore fixé*")
      : deal.amountSat ? `**${satToLtc(deal.amountSat)} LTC**${deal.quote ? `\n${quoteText(deal.quote)}` : ""}` : tr(deal, "*not set yet*", "*pas encore fixé*");

  function isStaff(member) {
    if (!member) return false;
    return (
      member.permissions?.has(PermissionFlagsBits.Administrator) ||
      (options.staffRoleId && member.roles?.cache?.has(options.staffRoleId)) ||
      (options.ownerRoleId && member.roles?.cache?.has(options.ownerRoleId))
    );
  }

  /* Staff of ONE deal: general staff / administrators, or the holder of the role of the deal's amount range. */
  const ltcAccess = () => (store.access = Array.isArray(store.access) ? store.access : []);
  /* LTC tickets are private: only administrators and the roles given with /access count as staff there.
     PayPal tickets keep the general staff role and the role of the range. */
  const staffFor = (deal, member) => {
    if (deal && !isPaypal(deal)) {
      return Boolean(
        member?.permissions?.has(PermissionFlagsBits.Administrator) ||
          (options.ownerRoleId && member?.roles?.cache?.has(options.ownerRoleId)) ||
          ltcAccess().some((id) => member?.roles?.cache?.has(id))
      );
    }
    return isStaff(member) || Boolean(dealTierRole(deal) && member?.roles?.cache?.has(dealTierRole(deal)));
  };

  function button(id, label, style = ButtonStyle.Secondary, emoji) {
    const b = new ButtonBuilder().setCustomId(`mm:${id}`).setLabel(label).setStyle(style);
    if (emoji) b.setEmoji(emoji);
    return b;
  }

  /* ---------- look & feel ---------- */

  const STEPS = ["Partner", "Roles", "Amount", "Payment", "Delivery", "Payout"];
  const STEPS_FR = ["Partenaire", "Rôles", "Montant", "Paiement", "Livraison", "Versement"];
  const STEP_OF = { partner: 0, roles: 1, amount: 2, amount_confirm: 2, choose_pp: 3, awaiting_payment: 3, confirming: 3, funded: 4, released: 5, payout_pending: 5, paying: 5, done: 6 };
  const STATE_COLOR = {
    partner: 0x5865f2, roles: 0x5865f2, amount: 0x5865f2, amount_confirm: 0x5865f2, choose_pp: 0x0070ba,
    awaiting_payment: 0xfaa61a, confirming: 0xf57c00, funded: 0x2ecc71, released: 0x1abc9c, payout_pending: 0x1abc9c, paying: 0x1abc9c,
    done: 0x2ecc71, refunded: 0x747f8d, cancelled: 0x747f8d,
  };

  /* "▰▰▰▰▰▱  Step 5 of 6 · Delivery" */
  const stepper = (deal) => {
    const current = STEP_OF[deal.state];
    if (current === undefined) return "";
    if (current >= STEPS.length) return `${bar(STEPS.length, STEPS.length, STEPS.length)}  **${tr(deal, "Complete", "Terminé")}**`;
    const name = tr(deal, STEPS, STEPS_FR)[current];
    return `${bar(current + 1, STEPS.length, STEPS.length)}  ${tr(deal, `Step ${current + 1} of ${STEPS.length}`, `Étape ${current + 1} sur ${STEPS.length}`)}  ·  **${name}**`;
  };

  const bar = (done, total, width = 10) => {
    const filled = Math.max(0, Math.min(width, Math.round((width * done) / Math.max(1, total))));
    return "▰".repeat(filled) + "▱".repeat(width - filled);
  };

  const unix = (ms) => Math.floor(ms / 1000);

  const qrUrl = (deal) =>
    `https://api.qrserver.com/v1/create-qr-code/?size=220x220&margin=10&format=png&data=${encodeURIComponent(
      `litecoin:${deal.address}?amount=${(deal.amountSat / SAT_PER_LTC).toFixed(8)}`
    )}`;

  /* What is going on and who has to do what, as a heading plus a quoted block. */
  function stateText(deal) {
    const pp = isPaypal(deal);
    const T = (en, fr) => tr(deal, en, fr);
    const sender = mention(deal.senderId);
    const receiver = mention(deal.receiverId);
    const block = (title, lines = []) => [`### ${title}`, ...lines.map((l) => `> ${l}`)].join("\n");
    switch (deal.state) {
      case "partner":
        return block(T("➕  Add your partner", "➕  Ajoute ton partenaire"), [T("Click the button below and send their **@mention or user ID**.", "Clique sur le bouton ci-dessous et envoie son **@mention ou son ID**.")]);
      case "roles":
        return pp
          ? block(T("🎭  Pick your roles", "🎭  Choisissez vos rôles"), [T("📤 The **payer** sends the money.", "📤 Le **payeur** envoie l'argent."), T("📥 The **seller** gets paid when the deal is done.", "📥 Le **vendeur** est payé quand le deal est terminé.")])
          : block(T("🎭  Pick your roles", "🎭  Choisissez vos rôles"), [T("📤 The **sender** pays the LTC.", "📤 L'**expéditeur** paie les LTC."), T("📥 The **receiver** gets it when the deal is done.", "📥 Le **destinataire** les reçoit quand le deal est terminé.")]);
      case "amount":
        return pp
          ? block(T("💰  Set the amount", "💰  Fixe le montant"), [
              T(`${sender} press the button, **choose $ or €**, then type the amount.`, `${sender} appuie sur le bouton, **choisis $ ou €**, puis écris le montant.`),
            ])
          : block(T("💰  Set the amount", "💰  Fixe le montant"), [
              T(`${sender} type it in money (\`5$\`, \`5€\`) or in LTC (\`0.25 ltc\`).`, `${sender} écris-le en argent (\`5$\`, \`5€\`) ou en LTC (\`0.25 ltc\`).`),
              T("With a plain number, I ask which one you mean.", "Avec un nombre seul, je te demande ce que tu veux dire."),
            ]);
      case "amount_confirm":
        return block(pp ? T("🤝  Waiting for the seller", "🤝  En attente du vendeur") : T("🤝  Waiting for the receiver", "🤝  En attente du destinataire"), [
          T(`${receiver} accept or decline on the **amount card** below.`, `${receiver} accepte ou refuse sur la **carte du montant** ci-dessous.`),
          pp ? T("🔒 Once confirmed, the amount is locked.", "🔒 Une fois confirmé, le montant est verrouillé.") : T("🔒 Once confirmed, the LTC figure is locked.", "🔒 Une fois confirmé, le montant en LTC est verrouillé."),
        ]);
      case "choose_pp":
        return block(T("💙  A staff member gives their PayPal", "💙  Un staff donne son PayPal"), [
          T(`${staffPing(deal)} press **PayPal** and enter the PayPal email that receives this payment.`, `${staffPing(deal)} appuyez sur **PayPal** et entrez l'email PayPal qui reçoit ce paiement.`),
          T("The two people of the deal cannot do this. The payer sees the PayPal right after.", "Les deux personnes du deal ne peuvent pas le faire. Le payeur voit le PayPal juste après."),
        ]);
      case "awaiting_payment":
        return pp
          ? block(T("💳  Waiting for the PayPal payment", "💳  En attente du paiement PayPal"), [
              T(`${sender} pay as shown in the **payment card** below.`, `${sender} paie comme indiqué sur la **carte de paiement** ci-dessous.`),
              deal.paidClaimed
                ? T("Staff is checking PayPal, this updates when it is verified.", "Le staff vérifie PayPal, ça se met à jour dès que c'est validé.")
                : T("Then click **I've paid**, staff checks PayPal.", "Clique ensuite sur **J'ai payé**, le staff vérifie PayPal."),
            ])
          : block(T("💳  Waiting for the payment", "💳  En attente du paiement"), [
              T(`${sender} send the exact amount shown in the **payment card** below.`, `${sender} envoie le montant exact indiqué sur la **carte de paiement** ci-dessous.`),
              T("The bot spots it by itself, nothing to click.", "Le bot le détecte tout seul, rien à cliquer."),
            ]);
      case "confirming":
        return block(T("⏳  Payment spotted", "⏳  Paiement détecté"), [T("The network is confirming it.", "Le réseau le confirme."), T("This card updates by itself.", "Cette carte se met à jour toute seule.")]);
      case "funded":
        return block(pp ? T("🔒  Payment verified", "🔒  Paiement vérifié") : T("🔒  Funds secured", "🔒  Fonds sécurisés"), [
          T(`📥 ${receiver} deliver what was agreed.`, `📥 ${receiver} livre ce qui a été convenu.`),
          T(`📤 ${sender} click **Release** only once you really received it.`, `📤 ${sender} clique sur **Libérer** seulement quand tu as vraiment tout reçu.`),
        ]);
      case "released":
        return block(T("🔓  Funds released", "🔓  Fonds libérés"), [
          T(`📥 ${receiver} click **${pp ? "Enter my PayPal email" : "Enter my LTC address"}** to get paid.`, `📥 ${receiver} clique sur **${pp ? "Entrer mon email PayPal" : "Entrer mon adresse LTC"}** pour être payé.`),
        ]);
      case "payout_pending":
        return block(T("🏦  Staff is sending the money", "🏦  Le staff envoie l'argent"), [
          T(`Staff sends **${fmtFiat(deal.amountCents, deal.currency)}** to \`${deal.payoutPaypal}\`.`, `Le staff envoie **${fmtFiat(deal.amountCents, deal.currency)}** à \`${deal.payoutPaypal}\`.`),
          T("This card updates when it is done.", "Cette carte se met à jour quand c'est fait."),
        ]);
      case "paying": return block(T("📤  Sending the funds…", "📤  Envoi des fonds…"));
      case "done": return block(T("🎉  Deal complete", "🎉  Deal terminé"), [T("Thank you both 💜", "Merci à vous deux 💜")]);
      case "refunded":
        return block(T("↩️  Refunded", "↩️  Remboursé"), [
          pp ? T("The payment went back to the payer.", "Le paiement est retourné au payeur.") : T("The funds went back to the sender.", "Les fonds sont retournés à l'expéditeur."),
        ]);
      case "cancelled":
        return block(
          T("✖️  Cancelled", "✖️  Annulé"),
          deal.address
            ? [T("Do **not** send any LTC to the deposit address anymore.", "N'envoie **plus** de LTC à l'adresse de dépôt.")]
            : deal.ref
              ? [T("Do **not** send any money anymore.", "N'envoie **plus** d'argent.")]
              : [T("Nothing was paid.", "Rien n'a été payé.")]
        );
      default: return "";
    }
  }

  /* A step card: one message per step, several panels (embeds) in it:
       1. header  : progress + what to do now
       2. details : sender, receiver, amount (from the roles step on)
       3. result  : payout or refund transaction (when finished)
     Each new step posts a new card; the previous one folds into one line (see advance()).
     The payment (address, QR, live confirmations) is its own message, see paymentEmbed(). */
  function dealEmbeds(deal) {
    const T = (en, fr) => tr(deal, en, fr);
    const panels = [];
    const color = deal.frozen ? COLORS.bad : STATE_COLOR[deal.state] || COLORS.info;

    // 1. header
    panels.push(
      new EmbedBuilder()
        .setColor(color)
        .setTitle(isPaypal(deal) ? `💙  PayPal Middleman  ·  Deal #${deal.n}` : `💱  Litecoin Middleman  ·  Deal #${deal.n}`)
        .setDescription(
          [
            deal.frozen ? frozenLine(deal) : null,
            deal.notice || null,
            stepper(deal) || null,
            stateText(deal) || null,
          ].filter(Boolean).join("\n​\n")
        )
    );

    // 2. details (from the roles step on)
    const amountLine = amountText(deal);
    if (deal.state !== "partner") panels.push(
      new EmbedBuilder()
        .setColor(0x4f545c)
        .setTitle(T("📋  Deal details", "📋  Détails du deal"))
        .addFields(
          { name: `📤  ${words(deal).sender}`, value: deal.senderId ? mention(deal.senderId) : T("*waiting…*", "*en attente…*"), inline: true },
          { name: `📥  ${words(deal).receiver}`, value: deal.receiverId ? mention(deal.receiverId) : T("*waiting…*", "*en attente…*"), inline: true },
          { name: T("💰  Amount", "💰  Montant"), value: amountLine, inline: true },
          ...(deal.tier ? [{ name: T("🎚️  Range", "🎚️  Tranche"), value: deal.tier.label, inline: true }] : [])
        )
    );

    // 3. result
    if (deal.payoutTxid || deal.refundTxid) {
      const refund = Boolean(deal.refundTxid);
      panels.push(
        new EmbedBuilder()
          .setColor(refund ? COLORS.grey : COLORS.ok)
          .setTitle(refund ? T("↩️  Refund", "↩️  Remboursement") : T("🏦  Payout", "🏦  Versement"))
          .setDescription(
            [
              `${txLink(refund ? deal.refundTxid : deal.payoutTxid)}`,
              `\`${refund ? deal.refundAddress : deal.payoutAddress}\``,
              T(`🧾 Network fee: ${satToLtc(deal.feeSat)} LTC (deducted from the amount sent)`, `🧾 Frais réseau : ${satToLtc(deal.feeSat)} LTC (déduits du montant envoyé)`),
            ].join("\n")
          )
      );
    }

    // 3b. PayPal result: staff sent the money (or refunded it)
    if (isPaypal(deal) && (deal.state === "done" || deal.state === "refunded")) {
      const refund = deal.state === "refunded";
      panels.push(
        new EmbedBuilder()
          .setColor(refund ? COLORS.grey : COLORS.ok)
          .setTitle(refund ? T("↩️  Refund", "↩️  Remboursement") : T("🏦  Payout", "🏦  Versement"))
          .setDescription(
            [
              refund
                ? T("Refunded to the payer by staff.", "Remboursé au payeur par le staff.")
                : T(`**${fmtFiat(deal.amountCents, deal.currency)}** sent to \`${deal.payoutPaypal}\` by staff.`, `**${fmtFiat(deal.amountCents, deal.currency)}** envoyés à \`${deal.payoutPaypal}\` par le staff.`),
              deal.resultNote ? `🧾 ${deal.resultNote}` : null,
            ].filter(Boolean).join("\n")
          )
      );
    }

    panels[panels.length - 1]
      .setFooter({
        text: isPaypal(deal)
          ? T("Azari  ·  every PayPal payment is checked and sent by staff", "Azari  ·  chaque paiement PayPal est vérifié et envoyé par le staff")
          : T("Azari  ·  funds are held by the bot until release", "Azari  ·  les fonds sont gardés par le bot jusqu'à la libération"),
      })
      .setTimestamp();
    return panels;
  }

  /* The payment card is a message of its own, edited in place while the payment goes through:
     instructions -> payment spotted (confirmations 1/2, 2/2) -> payment confirmed. */
  function paypalPaymentEmbed(deal) {
    const T = (en, fr) => tr(deal, en, fr);
    const embed = new EmbedBuilder().setTimestamp();
    if (deal.state === "cancelled") {
      return embed.setColor(COLORS.grey).setTitle(T("✖️  Payment cancelled", "✖️  Paiement annulé")).setDescription(T("The deal was cancelled. Do **not** send any money anymore.", "Le deal a été annulé. N'envoie **plus** d'argent."));
    }
    if (deal.state === "refunded") {
      return embed.setColor(COLORS.grey).setTitle(T("↩️  Payment refunded", "↩️  Paiement remboursé")).setDescription(T("The payment went back to the payer.", "Le paiement est retourné au payeur."));
    }
    if (deal.state !== "awaiting_payment") {
      return embed
        .setColor(COLORS.ok)
        .setTitle(T("✅  Payment verified", "✅  Paiement vérifié"))
        .setDescription([
          T(`**${fmtFiat(deal.amountCents, deal.currency)}** received and checked by staff.`, `**${fmtFiat(deal.amountCents, deal.currency)}** reçus et vérifiés par le staff.`),
          "​",
          T("Staff holds the payment until the deal is done.", "Le staff garde le paiement jusqu'à la fin du deal."),
        ].join("\n"));
    }
    return embed
      .setColor(deal.paidClaimed ? 0xf57c00 : 0xfaa61a)
      .setTitle(deal.paidClaimed ? T("⏳  Waiting for staff to verify", "⏳  En attente de la vérification du staff") : T("💙  PayPal payment instructions", "💙  Instructions de paiement PayPal"))
      .setDescription(
        [
          deal.frozen ? `${frozenLine(deal)}\n​` : null,
          T(`📤 ${mention(deal.senderId)} send exactly`, `📤 ${mention(deal.senderId)} envoie exactement`),
          `\`\`\`${fmtFiat(deal.amountCents, deal.currency)}\`\`\``,
          T(`to this PayPal account (**${deal.ppLabel}**)`, `sur ce compte PayPal (**${deal.ppLabel}**)`),
          `\`\`\`${deal.ppEmail}\`\`\``,
          T("and write this **reference** in the PayPal note", "et écris cette **référence** dans la note PayPal"),
          `\`\`\`${deal.ref}\`\`\``,
          cfg.paypalNote ? `ℹ️ ${cfg.paypalNote}` : null,
          T("🔒 The amount is **locked**.", "🔒 Le montant est **verrouillé**."),
          "​",
          T("### ⏱️  Status", "### ⏱️  Statut"),
          deal.paidClaimed
            ? T("🔔 The payer says it is sent. Staff is checking PayPal.", "🔔 Le payeur dit l'avoir envoyé. Le staff vérifie PayPal.")
            : T("⏳ Waiting for your payment. Once it is sent, click **I've paid**.", "⏳ En attente de ton paiement. Une fois envoyé, clique sur **J'ai payé**."),
        ].filter(Boolean).join("\n")
      );
  }

  function paymentEmbed(deal) {
    if (isPaypal(deal)) return paypalPaymentEmbed(deal);
    const T = (en, fr) => tr(deal, en, fr);
    const need = cfg.confirmations;
    const live = deal.state === "awaiting_payment" || deal.state === "confirming";
    const embed = new EmbedBuilder().setTimestamp();

    if (deal.state === "cancelled") {
      return embed.setColor(COLORS.grey).setTitle(T("✖️  Payment cancelled", "✖️  Paiement annulé")).setDescription(T("The deal was cancelled. Do **not** send any LTC to this address anymore.", "Le deal a été annulé. N'envoie **plus** de LTC à cette adresse."));
    }
    if (deal.state === "refunded") {
      return embed.setColor(COLORS.grey).setTitle(T("↩️  Payment refunded", "↩️  Paiement remboursé")).setDescription(T("The funds went back to the sender.", "Les fonds sont retournés à l'expéditeur."));
    }

    if (live) {
      const confirming = deal.state === "confirming";
      const checked = deal.lastCheck ? T(`🔄 Last check <t:${unix(deal.lastCheck)}:R>`, `🔄 Dernière vérification <t:${unix(deal.lastCheck)}:R>`) : null;
      embed
        .setColor(confirming ? 0xf57c00 : 0xfaa61a)
        .setTitle(confirming ? T("⏳  Payment spotted", "⏳  Paiement détecté") : T("💳  Payment instructions", "💳  Instructions de paiement"))
        .setDescription(
          [
            deal.frozen ? `${frozenLine(deal)}\n​` : null,
            T(`📤 ${mention(deal.senderId)} send exactly`, `📤 ${mention(deal.senderId)} envoie exactement`),
            `\`\`\`${satToLtc(deal.amountSat)} LTC\`\`\``,
            T("to this address", "à cette adresse"),
            `\`\`\`${deal.address}\`\`\``,
            T("🔒 The amount is **locked**, it will not change even if the price moves.", "🔒 Le montant est **verrouillé**, il ne changera pas même si le cours bouge."),
            "​",
            "### ⏱️  Confirmations",
            confirming
              ? T(
                  `${bar(deal.confirmations, need)}  **${Math.min(deal.confirmations, need)}/${need}**  ·  seen **${satToLtc(deal.seenSat)} LTC**`,
                  `${bar(deal.confirmations, need)}  **${Math.min(deal.confirmations, need)}/${need}**  ·  vus **${satToLtc(deal.seenSat)} LTC**`
                )
              : T(
                  `${bar(0, need)}  waiting for the payment\nNeeds ${need} confirmation(s) after sending (about ${Math.round(need * 2.5)} min)`,
                  `${bar(0, need)}  en attente du paiement\nIl faut ${need} confirmation(s) après l'envoi (environ ${Math.round(need * 2.5)} min)`
                ),
            checked,
          ].filter(Boolean).join("\n")
        );
      if (cfg.qr && deal.address) embed.setThumbnail(qrUrl(deal));
      return embed;
    }

    // funded, and everything after it
    const txs = (deal.paymentTxids || []).map(txLink).join("   ");
    return embed
      .setColor(COLORS.ok)
      .setTitle(T("✅  Payment confirmed", "✅  Paiement confirmé"))
      .setDescription(
        [
          T(`**${satToLtc(deal.receivedSat || deal.amountSat)} LTC** received and confirmed.`, `**${satToLtc(deal.receivedSat || deal.amountSat)} LTC** reçus et confirmés.`),
          `${bar(need, need)}  **${need}/${need}** confirmations`,
          txs ? `🔗 ${txs}` : null,
          "​",
          T("The bot holds the funds until the deal is done.", "Le bot garde les fonds jusqu'à la fin du deal."),
        ].filter(Boolean).join("\n")
      );
  }

  const paymentComponents = (deal) => (deal.state === "awaiting_payment" || deal.state === "confirming" ? dealComponents(deal) : []);

  async function postPaymentCard(deal) {
    const channel = await getChannel(deal);
    if (!channel) return;
    const message = await channel
      .send({ content: mention(deal.senderId), embeds: [paymentEmbed(deal)], components: paymentComponents(deal), allowedMentions: { users: [deal.senderId] } })
      .catch(() => null);
    deal.payMsgId = message?.id || "";
    saveStore();
  }

  /* Edits the payment card in place (an edit does not ping, the short notices below do). */
  async function refreshPaymentCard(deal) {
    if (!deal.payMsgId || !["awaiting_payment", "confirming", "funded", "cancelled", "refunded"].includes(deal.state)) return;
    deal.lastRefresh = Date.now();
    const channel = await getChannel(deal);
    const message = await channel?.messages.fetch(deal.payMsgId).catch(() => null);
    await message?.edit({ embeds: [paymentEmbed(deal)], components: paymentComponents(deal) }).catch(() => {});
  }

  function dealComponents(deal) {
    const T = (en, fr) => tr(deal, en, fr);
    const rows = [];
    const s = deal.state;
    const main = [];

    if (s === "partner") main.push(button("partner", T("Add the other person", "Ajouter l'autre personne"), ButtonStyle.Primary, "➕"));
    const pp = isPaypal(deal);
    if (s === "roles") {
      main.push(
        button("role:sender", pp ? T("I pay", "Je paie") : T("I send the LTC", "J'envoie les LTC"), ButtonStyle.Primary, "📤"),
        button("role:receiver", pp ? T("I get paid", "Je suis payé") : T("I receive the LTC", "Je reçois les LTC"), ButtonStyle.Success, "📥")
      );
    }
    if (s === "amount") main.push(button("amount", T("Set the amount", "Fixer le montant"), ButtonStyle.Primary, "💰"));
    if (s === "choose_pp") {
      main.push(button("staffpp", "PayPal", ButtonStyle.Primary, "💙"));
    }
    if (s === "funded") main.push(button("release", T("Release the funds", "Libérer les fonds"), ButtonStyle.Success, "🔓"));
    if (s === "released") main.push(button("payout", pp ? T("Enter my PayPal email", "Entrer mon email PayPal") : T("Enter my LTC address", "Entrer mon adresse LTC"), ButtonStyle.Success, "🏦"));
    if (s === "awaiting_payment" || s === "confirming") main.push(button("copy", T("Copy details", "Copier les infos"), ButtonStyle.Secondary, "📋"));
    if (pp && s === "awaiting_payment" && !deal.paidClaimed) main.push(button("paid", T("I've paid", "J'ai payé"), ButtonStyle.Success, "💸"));
    if (["partner", "roles", "amount", "amount_confirm", "choose_pp", "awaiting_payment"].includes(s) && !(pp && deal.paidClaimed)) main.push(button("cancel", T("Cancel", "Annuler"), ButtonStyle.Danger, "✖️"));
    if (["awaiting_payment", "confirming", "funded", "released", "payout_pending"].includes(s) && !deal.frozen) main.push(button("dispute", T("Call staff", "Appeler le staff"), ButtonStyle.Danger, "🚨"));

    if (staffComponents(deal).length) main.push(button("staff", T("Staff tools", "Outils staff"), ButtonStyle.Secondary, "🛠️"));
    if (main.length) rows.push(new ActionRowBuilder().addComponents(main));
    return rows;
  }

  /* Buttons shown only inside the private "Staff tools" panel. */
  function staffComponents(deal) {
    const T = (en, fr) => tr(deal, en, fr);
    const s = deal.state;
    const staff = [];
    if (deal.frozen) staff.push(button("unfreeze", T("Unfreeze", "Dégeler"), ButtonStyle.Secondary, "🧊"));
    if (isPaypal(deal)) {
      if (s === "awaiting_payment") {
        staff.push(button("mark_paid", T("Payment received", "Paiement reçu"), ButtonStyle.Success, "✅"));
      }
      if (s === "funded") staff.push(button("force_release", T("Force release", "Forcer la libération"), ButtonStyle.Primary, "⚖️"));
      if (s === "payout_pending") staff.push(button("payout_sent", T("Payout sent", "Versement envoyé"), ButtonStyle.Success, "🏦"));
      if (["funded", "released", "payout_pending"].includes(s)) staff.push(button("refund", T("Refund payer", "Rembourser le payeur"), ButtonStyle.Danger, "↩️"));
    } else {
      if (s === "funded") staff.push(button("force_release", T("Force release", "Forcer la libération"), ButtonStyle.Primary, "⚖️"));
      if (s === "confirming" || s === "funded" || s === "released") staff.push(button("refund", T("Refund sender", "Rembourser l'expéditeur"), ButtonStyle.Danger, "↩️"));
    }
    if (FINAL.has(s)) staff.push(button("close", T("Close channel", "Fermer le salon"), ButtonStyle.Secondary, "🗑️"));
    return staff.length ? [new ActionRowBuilder().addComponents(staff)] : [];
  }

  const render = (deal) => ({ embeds: dealEmbeds(deal), components: dealComponents(deal) });

  async function getChannel(deal) {
    return client.channels.fetch(deal.channelId).catch(() => null);
  }

  /* Acknowledges a click on a deal card (or on the private staff panel) and refreshes the live cards. */
  async function ack(interaction, deal, refresh = true) {
    const onCard = interaction.message?.id && [deal.messageId, deal.payMsgId].includes(interaction.message.id);
    if (onCard) await interaction.deferUpdate();
    else await interaction.update({ content: tr(deal, "✅ Done.", "✅ Fait."), components: [] });
    if (refresh) await refreshMain(deal);
  }

  /* Re-draws the active step card (if any) and the payment card (if any). */
  async function refreshMain(deal) {
    deal.lastRefresh = Date.now();
    const channel = await getChannel(deal);
    if (!channel) return;
    if (deal.messageId) {
      try {
        const message = await channel.messages.fetch(deal.messageId);
        await message.edit(render(deal));
      } catch {
        const message = await channel.send(render(deal)).catch(() => null);
        if (message) {
          deal.messageId = message.id;
          saveStore();
        }
      }
    }
    await refreshPaymentCard(deal).catch(() => {});
  }

  /* ---------- step cards: every step is a NEW card at the bottom, the previous one folds into one line ---------- */

  const foldedEmbed = (text) => new EmbedBuilder().setColor(0x4f545c).setDescription(text);

  /* Folds the active step card into a one-line summary (buttons removed). */
  async function foldStepCard(deal, text) {
    if (!deal.messageId) return;
    const channel = await getChannel(deal);
    const message = await channel?.messages.fetch(deal.messageId).catch(() => null);
    await message?.edit({ content: "", embeds: [foldedEmbed(text)], components: [] }).catch(() => {});
    deal.messageId = "";
  }

  /* Posts the card of the current state at the bottom of the ticket (pings make it a notification too). */
  async function postStepCard(deal, ping = []) {
    const channel = await getChannel(deal);
    if (!channel) return;
    const users = ping.filter((id) => /^\d{15,25}$/.test(String(id)));
    const roles = ping.filter((x) => /^<@&\d+>$/.test(String(x))).map((x) => String(x).slice(3, -1));
    const others = ping.filter((x) => x && !/^\d{15,25}$/.test(String(x)));
    const content = [...users.map((id) => mention(id)), ...others].join(" ");
    const message = await channel
      .send({ content: content || undefined, ...render(deal), allowedMentions: { users, roles } })
      .catch(() => null);
    deal.messageId = message?.id || "";
    saveStore();
  }

  /* Next step: fold the previous card, then post the new one. */
  async function advance(deal, { summary, ping = [], notice = "" } = {}) {
    await foldStepCard(deal, summary || tr(deal, "✅  **Done**", "✅  **Fait**"));
    deal.notice = notice;
    await postStepCard(deal, ping);
  }

  /* A short coloured card (with pings) posted under the main deal card. */
  async function notify(deal, { title, body, color = COLORS.info, ping = [], thumbnail, components }) {
    const channel = await getChannel(deal);
    if (!channel) return;
    const embed = new EmbedBuilder().setColor(color).setTitle(title).setDescription(body).setTimestamp();
    if (thumbnail) embed.setThumbnail(thumbnail);
    const mentions = ping.filter(Boolean).map((id) => (/^\d{15,25}$/.test(String(id)) ? mention(id) : id));
    await channel
      .send({ content: mentions.join(" ") || undefined, embeds: [embed], components, allowedMentions: { parse: ["users", "roles"] } })
      .catch(() => {});
  }

  /* ---------- the amount card: it carries its own Confirm / Decline buttons ---------- */

  const AMOUNT_CARD = (deal) => ({
    pending: { title: tr(deal, "💰  Amount to confirm", "💰  Montant à confirmer"), color: COLORS.wait },
    confirmed: { title: tr(deal, "✅  Amount confirmed", "✅  Montant confirmé"), color: COLORS.ok },
    declined: { title: tr(deal, "❌  Amount declined", "❌  Montant refusé"), color: COLORS.grey },
    superseded: { title: tr(deal, "↪️  Amount replaced", "↪️  Montant remplacé"), color: COLORS.grey },
  });

  function amountCard(deal, status = "pending", by = null) {
    const T = (en, fr) => tr(deal, en, fr);
    const info = AMOUNT_CARD(deal)[status];
    const pp = isPaypal(deal);
    const lines = [
      T(`${mention(deal.senderId)} set the amount to`, `${mention(deal.senderId)} a fixé le montant à`),
      pp ? `\`\`\`${fmtFiat(deal.amountCents, deal.currency)}\`\`\`` : `\`\`\`${satToLtc(deal.amountSat)} LTC\`\`\``,
      !pp && deal.quote ? quoteText(deal.quote) : "",
      "",
    ];
    if (status === "pending") {
      lines.push(
        T(`📥 ${mention(deal.receiverId)} do you accept this amount?`, `📥 ${mention(deal.receiverId)} acceptes-tu ce montant ?`),
        pp ? T("🔒 Once you confirm, the amount is locked.", "🔒 Une fois confirmé, le montant est verrouillé.") : T("🔒 Once you confirm, the LTC figure is locked.", "🔒 Une fois confirmé, le montant en LTC est verrouillé.")
      );
    }
    if (status === "confirmed") lines.push(T(`Confirmed by ${mention(by)}. The amount is locked.`, `Confirmé par ${mention(by)}. Le montant est verrouillé.`));
    if (status === "declined") lines.push(T(`Declined by ${mention(by)}.`, `Refusé par ${mention(by)}.`));
    if (status === "superseded") lines.push(T("A new amount was proposed, or the deal was cancelled.", "Un nouveau montant a été proposé, ou le deal a été annulé."));
    return new EmbedBuilder().setColor(info.color).setTitle(info.title).setDescription(lines.join("\n")).setTimestamp();
  }

  const amountButtons = (deal) => [
    new ActionRowBuilder().addComponents(
      button("confirm_amount", tr(deal, "Confirm", "Confirmer"), ButtonStyle.Success, "✅"),
      button("decline_amount", tr(deal, "Decline", "Refuser"), ButtonStyle.Danger, "❌")
    ),
  ];

  async function postAmountCard(deal) {
    const channel = await getChannel(deal);
    if (!channel) return;
    const message = await channel
      .send({ content: mention(deal.receiverId), embeds: [amountCard(deal)], components: amountButtons(deal), allowedMentions: { users: [deal.receiverId] } })
      .catch(() => null);
    deal.amountMsgId = message?.id || "";
    saveStore();
  }

  /* Closes the pending amount card (buttons removed) when it is replaced or the deal is cancelled. */
  async function closeAmountCard(deal, status) {
    if (!deal.amountMsgId) return;
    const channel = await getChannel(deal);
    const message = await channel?.messages.fetch(deal.amountMsgId).catch(() => null);
    await message?.edit({ embeds: [amountCard(deal, status)], components: [] }).catch(() => {});
    deal.amountMsgId = "";
  }

  /* Validates an amount typed by the sender, stores it and posts the Confirm / Decline card. */
  async function setDealAmount(deal, text, chosenCurrency) {
    const T = (en, fr) => tr(deal, en, fr);
    if (!["amount", "amount_confirm"].includes(deal.state)) return { error: T("The amount can no longer be changed.", "Le montant ne peut plus être modifié.") };

    if (isPaypal(deal)) {
      const parsed = parseFiatCents(text, deal, chosenCurrency);
      if (parsed.error) return { error: parsed.error };
      if (parsed.cents < cfg.paypalMinCents) return { error: T(`Minimum deal: ${fmtFiat(cfg.paypalMinCents, parsed.currency)}.`, `Deal minimum : ${fmtFiat(cfg.paypalMinCents, parsed.currency)}.`) };
      const tierError = await checkTier(deal, { cents: parsed.cents, currency: parsed.currency });
      if (tierError) return { error: tierError };
      await closeAmountCard(deal, "superseded");
      deal.amountCents = parsed.cents;
      deal.currency = parsed.currency;
      deal.state = "amount_confirm";
      saveStore();
      await foldStepCard(deal, T(`💰  **Amount proposed**  ·  ${fmtFiat(deal.amountCents, deal.currency)}`, `💰  **Montant proposé**  ·  ${fmtFiat(deal.amountCents, deal.currency)}`));
      await postAmountCard(deal);
      return {};
    }

    const result = await resolveAmount(text, deal).catch((error) => ({ error: error?.message || String(error) }));
    if (result.error) return { error: result.error };
    if (result.sat < cfg.minSat) {
      return { error: T(`That is only ${satToLtc(result.sat)} LTC. Minimum deal: ${satToLtc(cfg.minSat)} LTC.`, `Ça ne fait que ${satToLtc(result.sat)} LTC. Deal minimum : ${satToLtc(cfg.minSat)} LTC.`) };
    }
    const tierError = await checkTier(deal, { sat: result.sat, quote: result.quote });
    if (tierError) return { error: tierError };
    await closeAmountCard(deal, "superseded"); // a previous, still pending card is replaced
    deal.amountSat = result.sat;
    deal.quote = result.quote;
    deal.state = "amount_confirm";
    saveStore();
    await foldStepCard(deal, T(`💰  **Amount proposed**  ·  ${satToLtc(deal.amountSat)} LTC`, `💰  **Montant proposé**  ·  ${satToLtc(deal.amountSat)} LTC`));
    await postAmountCard(deal);
    return {};
  }

  /* Deal logs also go to the tickets logs channel of the multitools; settings changes only to MM_LOG_CHANNEL_ID. */
  async function logLine(text, settings = false) {
    const id = options.logChannelId || (settings ? "" : options.ticketLogChannel?.()) || "";
    if (!id) return;
    const channel = await client.channels.fetch(id).catch(() => null);
    if (channel?.isTextBased()) await channel.send({ content: text, allowedMentions: { parse: [] } }).catch(() => {});
  }

  /* The role to ping: the role of the range of the deal when it has one, otherwise the general staff role. */
  const staffPing = (deal) => {
    if (deal && !isPaypal(deal)) return ltcAccess().length ? ltcAccess().map((id) => `<@&${id}>`).join(" ") : "An administrator";
    const id = dealTierRole(deal) || options.staffRoleId;
    return id ? `<@&${id}>` : "Staff";
  };
  const reply = (interaction, content) => interaction.reply({ content, flags: ephemeral });

  /* ---------- amount ranges ("tiers"): the person picks one before the ticket opens ---------- */

  const tierLabel = (t) => `${CUR[cfg.tierCurrency]}${t.min}${t.max === null ? "+" : ` – ${CUR[cfg.tierCurrency]}${t.max}`}`;
  const tierSlug = (t) => (t.max === null ? `${t.min}plus` : `${t.min}-${t.max}`).replace(/\./g, "_");

  /* Before the first start the ranges come from MM_TIERS; then they live in the store and are managed with /tiers. */
  const seedTiers = () => parseTiers(cfg.tiersEnv).map((t, i) => ({ id: `t${i + 1}`, min: t.min, max: t.max, roleId: "" }));

  function ensureTiers() {
    if (store.tiersReady) return;
    store.tiers = seedTiers();
    store.nextTier = store.tiers.length + 1;
    store.tiersReady = true;
    saveStore();
  }

  function tierList() {
    const list = store.tiersReady ? store.tiers : seedTiers();
    return [...list].sort((a, b) => a.min - b.min || (a.max ?? Infinity) - (b.max ?? Infinity));
  }
  const tierById = (id) => tierList().find((t) => t.id === id);
  const tierRoleId = (id) => tierById(id)?.roleId || "";
  /* The role that handles a deal (live: a change made in /tiers applies at once). */
  const dealTierRole = (deal) => (deal?.tier ? tierRoleId(deal.tier.id) : "");

  const tierOf = (id) => {
    const t = tierById(id);
    return t ? { id: t.id, min: t.min, max: t.max, slug: tierSlug(t), currency: cfg.tierCurrency, label: tierLabel(t) } : undefined;
  };

  /* The choices of the menu, in the language of the person. */
  function tierOptions(lang) {
    const fr = lang === "fr";
    const sym = CUR[cfg.tierCurrency];
    return tierList().map((t) => ({
      value: t.id,
      label: tierLabel(t),
      slug: tierSlug(t),
      description:
        t.max === null
          ? (fr ? `Deals au-dessus de ${sym}${t.min}` : `Deals above ${sym}${t.min}`)
          : t.min === 0
            ? (fr ? `Deals jusqu'à ${sym}${t.max}` : `Deals up to ${sym}${t.max}`)
            : (fr ? `Deals de ${sym}${t.min} à ${sym}${t.max}` : `Deals from ${sym}${t.min} to ${sym}${t.max}`),
    }));
  }

  /* The typed amount in the currency of the ranges, or null when it cannot be told (no price available). */
  async function tierValue(deal, input) {
    const to = cfg.tierCurrency;
    const prices = () => getLtcPrice().catch(() => null);
    const convert = async (amount, from) => {
      if (from === to) return amount;
      const p = await prices();
      return p ? amount * (from === "USD" ? p.eur / p.usd : p.usd / p.eur) : null;
    };
    if (isPaypal(deal)) return convert(input.cents / 100, input.currency || cfg.paypalCurrency);
    if (input.quote && !input.quote.indicative) return convert(input.quote.fiat, input.quote.currency); // typed in dollars or euros
    const p = await prices();                                                                        // typed in LTC
    return p ? (input.sat / SAT_PER_LTC) * (to === "EUR" ? p.eur : p.usd) : null;
  }

  /* An error text when the amount does not fit the range chosen for the ticket, otherwise null. */
  async function checkTier(deal, input) {
    const tier = deal.tier;
    if (!tier) return null;
    const value = await tierValue(deal, input);
    if (value == null) return null; // cannot compare without a price: do not block
    if (value >= tier.min - 0.005 && (tier.max === null || value <= tier.max + 0.005)) return null;
    const shown = `${CUR[tier.currency]}${value.toFixed(2)}`;
    return tr(
      deal,
      `This ticket is for deals of ${tier.label}. Your amount is about ${shown}. Open a ticket in the right range, or type another amount.`,
      `Ce ticket est pour les deals de ${tier.label}. Ton montant fait environ ${shown}. Ouvre un ticket dans la bonne tranche, ou écris un autre montant.`
    );
  }

  /* ---------- /tiers: the amount ranges and the staff role of each one, managed from Discord ---------- */

  const MAX_TIERS = 25;
  const trButton = (id, label, style = ButtonStyle.Secondary, emoji) => {
    const b = new ButtonBuilder().setCustomId(`tr:${id}`).setLabel(label).setStyle(style);
    if (emoji) b.setEmoji(emoji);
    return b;
  };
  const tierActiveDeals = (t) => Object.values(store.deals).filter((d) => d.tier?.id === t.id && !FINAL.has(d.state));

  function tiersView(selectedId) {
    const list = tierList();
    const selected = list.find((t) => t.id === selectedId);
    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle("🎚️  Amount ranges")
      .setDescription(
        list.length
          ? list.map((t) => `**${tierLabel(t)}**  ·  ${t.roleId ? `<@&${t.roleId}>` : "*no role: general staff only*"}  ·  ${tierActiveDeals(t).length} open ticket(s)`).join("\n")
          : "*No range: tickets open without asking for one.*"
      )
      .setFooter({ text: "A member with the role of a range only sees and handles the tickets of that range  ·  the general staff role sees them all" });
    const rows = [];
    if (list.length) {
      rows.push(
        new ActionRowBuilder().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId("tr:pick")
            .setPlaceholder("Choose a range to set its role, edit or remove it")
            .addOptions(list.slice(0, MAX_TIERS).map((t) => ({ label: tierLabel(t), description: t.roleId ? "Has a staff role" : "No staff role", value: t.id, default: t.id === selectedId })))
        )
      );
    }
    if (selected) {
      const role = new RoleSelectMenuBuilder().setCustomId(`tr:role:${selected.id}`).setPlaceholder(`Staff role for ${tierLabel(selected)}`).setMinValues(1).setMaxValues(1);
      if (selected.roleId) role.setDefaultRoles([selected.roleId]);
      rows.push(new ActionRowBuilder().addComponents(role));
      rows.push(
        new ActionRowBuilder().addComponents(
          trButton(`edit:${selected.id}`, "Edit range", ButtonStyle.Secondary, "✏️"),
          trButton(`clear:${selected.id}`, "Clear role", ButtonStyle.Secondary, "🧹").setDisabled(!selected.roleId),
          trButton(`remove:${selected.id}`, "Remove", ButtonStyle.Danger, "🗑️")
        )
      );
    }
    rows.push(
      new ActionRowBuilder().addComponents(
        trButton("add", "Add a range", ButtonStyle.Primary, "➕").setDisabled(list.length >= MAX_TIERS),
        trButton("reset", "Back to defaults", ButtonStyle.Secondary, "🔄")
      )
    );
    return { embeds: [embed], components: rows };
  }

  function tiersModal(customId, title, tier) {
    const input = (id, label, required, value) => {
      const field = new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(TextInputStyle.Short).setRequired(required).setMaxLength(12);
      if (value !== undefined && value !== "") field.setValue(String(value));
      return new ActionRowBuilder().addComponents(field);
    };
    return new ModalBuilder().setCustomId(customId).setTitle(title).addComponents(
      input("from", `From (in ${cfg.tierCurrency})`, true, tier ? tier.min : ""),
      input("to", "To (empty = and more)", false, tier && tier.max !== null ? tier.max : "")
    );
  }

  /* When the role of a range changes, the tickets that are still open follow (the bot edits their permissions). */
  async function syncTierAccess(tierId, oldRoleId, newRoleId) {
    if (oldRoleId === newRoleId) return 0;
    let touched = 0;
    for (const deal of Object.values(store.deals)) {
      if (deal.tier?.id !== tierId || FINAL.has(deal.state)) continue;
      const channel = await client.channels.fetch(deal.channelId).catch(() => null);
      if (!channel?.permissionOverwrites) continue;
      try {
        if (oldRoleId && oldRoleId !== options.staffRoleId) await channel.permissionOverwrites.delete(oldRoleId);
        if (newRoleId) await channel.permissionOverwrites.edit(newRoleId, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true });
        touched++;
      } catch (error) {
        console.error(`⚠️ Could not update the access of ticket #${deal.n}:`, error?.message || error);
      }
    }
    return touched;
  }

  async function handleTiersModal(interaction, parts) {
    const kind = parts[2]; // add | edit
    const id = parts[3];
    const number = (text) => {
      const v = Number(String(text).trim().replace(",", "."));
      return Number.isFinite(v) && v >= 0 ? Math.round(v * 100) / 100 : null;
    };
    const from = number(interaction.fields.getTextInputValue("from"));
    const toRaw = interaction.fields.getTextInputValue("to").trim();
    const andMore = toRaw === "" || toRaw === "+";
    const to = andMore ? null : number(toRaw);
    if (from === null) return reply(interaction, "❌ \"From\" must be a number, for example `25`.");
    if (!andMore && to === null) return reply(interaction, "❌ \"To\" must be a number, or empty for \"and more\".");
    if (to !== null && to <= from) return reply(interaction, "❌ \"To\" must be bigger than \"From\".");

    ensureTiers();
    if (kind === "edit" && !store.tiers.some((t) => t.id === id)) return reply(interaction, "❌ This range no longer exists.");
    const others = store.tiers.filter((t) => t.id !== id);
    const clash = others.find((t) => from < (t.max ?? Infinity) && (to ?? Infinity) > t.min);
    if (clash) return reply(interaction, `❌ This range overlaps **${tierLabel(clash)}**. Change that one first.`);

    let tier;
    if (kind === "add") {
      if (store.tiers.length >= MAX_TIERS) return reply(interaction, `❌ You can have at most ${MAX_TIERS} ranges.`);
      tier = { id: `t${store.nextTier++}`, min: from, max: to, roleId: "" };
      store.tiers.push(tier);
    } else {
      tier = store.tiers.find((t) => t.id === id);
      if (!tier) return reply(interaction, "❌ This range no longer exists.");
      tier.min = from;
      tier.max = to;
    }
    saveStore();

    const view = tiersView(tier.id);
    if (interaction.isFromMessage?.()) await interaction.update(view);
    else await interaction.reply({ ...view, flags: ephemeral });
    return logLine(`🎚️ Range ${kind === "add" ? "added" : "changed"}: **${tierLabel(tier)}** (by <@${interaction.user.id}>).`, true);
  }

  /* ---------- /access: which roles can see and handle the (private) Litecoin tickets ---------- */
  const OPEN_PERMS = { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true };

  function accessView(note = "") {
    const list = ltcAccess();
    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle("🔐  Litecoin ticket access")
      .setDescription(
        [
          "A Litecoin ticket is **private**: only the person who opened it and the person they add can see it.",
          "Pick below the roles that may also see and handle **every** Litecoin ticket (for example your owners). Administrators always can.",
          "",
          list.length ? `**Roles with access:** ${list.map((id) => `<@&${id}>`).join(" ")}` : "**Roles with access:** none (only administrators)",
          note,
        ].filter((x) => x !== "").join("\n")
      );
    const menu = new RoleSelectMenuBuilder().setCustomId("ac:roles").setPlaceholder("Roles that can see every Litecoin ticket").setMinValues(0).setMaxValues(10);
    if (list.length) menu.setDefaultRoles(list.slice(0, 10));
    return { embeds: [embed], components: [new ActionRowBuilder().addComponents(menu)] };
  }

  async function syncAccess(oldIds, newIds) {
    let touched = 0;
    for (const deal of Object.values(store.deals)) {
      if (isPaypal(deal) || FINAL.has(deal.state)) continue;
      const channel = await client.channels.fetch(deal.channelId).catch(() => null);
      if (!channel?.permissionOverwrites) continue;
      try {
        for (const id of oldIds) if (!newIds.includes(id) && id !== options.staffRoleId) await channel.permissionOverwrites.delete(id);
        for (const id of newIds) await channel.permissionOverwrites.edit(id, OPEN_PERMS);
        touched++;
      } catch (error) {
        console.error(`⚠️ Could not update the access of ticket #${deal.n}:`, error?.message || error);
      }
    }
    return touched;
  }

  async function handleAccessAdmin(interaction) {
    if (!isAdmin(interaction.member)) return reply(interaction, "❌ Only administrators can change who sees the Litecoin tickets.");
    if (interaction.isChatInputCommand?.()) return interaction.reply({ ...accessView(), flags: ephemeral });
    if (interaction.customId !== "ac:roles") return;
    const old = [...ltcAccess()];
    const next = [...new Set(interaction.values || [])].filter((id) => id !== interaction.guild?.id);
    store.access = next;
    saveStore();
    const touched = await syncAccess(old, next);
    await interaction.update(accessView(touched ? `✅ Saved. ${touched} open ticket(s) updated.` : "✅ Saved."));
    return logLine(`🔐 Litecoin ticket access set to ${next.length ? next.map((id) => `<@&${id}>`).join(" ") : "administrators only"} (by <@${interaction.user.id}>).`, true);
  }

  async function handleTiersAdmin(interaction) {
    if (!isAdmin(interaction.member)) return reply(interaction, "❌ Only administrators can change the amount ranges.");
    ensureTiers();
    if (interaction.isChatInputCommand?.()) return interaction.reply({ ...tiersView(""), flags: ephemeral });

    const parts = String(interaction.customId || "").split(":"); // tr:action[:id]  |  tr:m:add  |  tr:m:edit:id
    if (interaction.isModalSubmit?.()) return handleTiersModal(interaction, parts);

    const [, action, id] = parts;
    const tier = store.tiers.find((t) => t.id === id);
    const gone = () => reply(interaction, "❌ This range no longer exists.");

    const setRole = async (roleId) => {
      const old = tier.roleId;
      tier.roleId = roleId;
      saveStore();
      await interaction.update(tiersView(tier.id));
      const touched = await syncTierAccess(tier.id, old, roleId);
      if (touched) await interaction.followUp({ content: `✅ The access of ${touched} open ticket(s) was updated.`, flags: ephemeral });
      return logLine(`🎚️ Range **${tierLabel(tier)}**: ${roleId ? `role set to <@&${roleId}>` : "role cleared"} (by <@${interaction.user.id}>).`, true);
    };

    switch (action) {
      case "pick":
        return interaction.update(tiersView(interaction.values?.[0] || ""));

      case "role":
        if (!tier) return gone();
        return setRole(interaction.values?.[0] || "");

      case "clear":
        if (!tier) return gone();
        return setRole("");

      case "add":
        if (store.tiers.length >= MAX_TIERS) return reply(interaction, `❌ You can have at most ${MAX_TIERS} ranges.`);
        return interaction.showModal(tiersModal("tr:m:add", "Add a range"));

      case "edit":
        if (!tier) return gone();
        return interaction.showModal(tiersModal(`tr:m:edit:${id}`, "Edit this range", tier));

      case "remove": {
        if (!tier) return gone();
        const running = tierActiveDeals(tier).length;
        return interaction.update({
          embeds: [
            new EmbedBuilder()
              .setColor(COLORS.bad)
              .setTitle("🗑️  Remove this range?")
              .setDescription(`**${tierLabel(tier)}**${tier.roleId ? `  ·  <@&${tier.roleId}>` : ""}${running ? `\n\n${running} open ticket(s) keep this range, but its role loses access to them.` : ""}`),
          ],
          components: [new ActionRowBuilder().addComponents(trButton(`rm_yes:${id}`, "Yes, remove", ButtonStyle.Danger), trButton(`rm_no:${id}`, "Cancel"))],
        });
      }

      case "rm_yes": {
        if (!tier) return gone();
        const old = tier.roleId;
        store.tiers = store.tiers.filter((t) => t.id !== id);
        saveStore();
        await interaction.update(tiersView(""));
        await syncTierAccess(id, old, "");
        return logLine(`🗑️ Range **${tierLabel(tier)}** removed by <@${interaction.user.id}>.`, true);
      }

      case "rm_no":
        return interaction.update(tiersView(id || ""));

      case "reset":
        return interaction.update({
          embeds: [
            new EmbedBuilder().setColor(COLORS.bad).setTitle("🔄  Back to the default ranges?").setDescription("All ranges are replaced by the default ones (**MM_TIERS** of your .env, or 0-25 … 2500+). **The roles you set are cleared.**"),
          ],
          components: [new ActionRowBuilder().addComponents(trButton("reset_yes", "Yes, reset", ButtonStyle.Danger), trButton("rm_no", "Cancel"))],
        });

      case "reset_yes": {
        const previous = store.tiers;
        const fresh = parseTiers(cfg.tiersEnv);
        store.tiers = fresh.map((t) => ({ id: `t${store.nextTier++}`, min: t.min, max: t.max, roleId: "" }));
        saveStore();
        await interaction.update(tiersView(""));
        for (const t of previous) if (t.roleId) await syncTierAccess(t.id, t.roleId, "");
        return logLine(`🔄 Ranges reset to the defaults by <@${interaction.user.id}>.`, true);
      }
    }
  }

  /* ---------- PayPal accounts, managed from Discord with /paypal ---------- */

  const MAX_PAYPAL = 4;
  const ppList = () => (store.paypal = Array.isArray(store.paypal) ? store.paypal : []);
  const ppActiveDeals = (account) => Object.values(store.deals).filter((d) => isPaypal(d) && d.ppId === account.id && !FINAL.has(d.state));
  const ppWaiting = (account) => ppActiveDeals(account).filter((d) => d.state === "awaiting_payment" && !d.paidClaimed);
  const isAdmin = (member) =>
    Boolean(member?.permissions?.has(PermissionFlagsBits.Administrator) || (options.ownerRoleId && member?.roles?.cache?.has(options.ownerRoleId)));

  /* configured: at least one account exists. available: at least one is present (not marked absent). */
  function paypalStatus() {
    return { configured: true, available: true };
  }

  /* The present account with the fewest deals in progress (never the one in `excludeId`). */
  function pickPaypal(excludeId) {
    const present = ppList().filter((a) => !a.away && a.id !== excludeId);
    present.sort((a, b) => ppActiveDeals(a).length - ppActiveDeals(b).length);
    return present[0] || null;
  }

  /* Deals waiting for a staff choice show the accounts that are present right now. */
  async function refreshChooseCards() {
    for (const deal of Object.values(store.deals)) {
      if (deal.state === "choose_pp") await refreshMain(deal).catch(() => {});
    }
  }

  /* The deal keeps a copy, so changing or removing an account never moves a deal that is already running. */
  function assignPaypal(deal, account) {
    deal.ppId = account.id;
    deal.ppEmail = account.email;
    deal.ppLabel = account.label;
    deal.ppHolder = account.holderId || "";
  }

  const ppButton = (id, label, style = ButtonStyle.Secondary, emoji) => {
    const b = new ButtonBuilder().setCustomId(`pp:${id}`).setLabel(label).setStyle(style);
    if (emoji) b.setEmoji(emoji);
    return b;
  };

  function paypalManagerView(admin) {
    const list = ppList();
    const embed = new EmbedBuilder()
      .setColor(0x0070ba)
      .setTitle("💙  PayPal accounts")
      .setDescription(
        list.length
          ? list.map((a) => `${a.away ? "🔴" : "🟢"}  **${a.label}**  ·  \`${a.email}\`${a.holderId ? `  ·  <@${a.holderId}>` : ""}\n${ppActiveDeals(a).length} deal(s) in progress`).join("\n\n")
          : "*No PayPal account yet.*\nAn administrator adds one with the button below."
      )
      .setFooter({ text: "A PayPal ticket needs at least one 🟢 present account  ·  each deal gets the least busy present one" });
    const rows = list.map((a) =>
      new ActionRowBuilder().addComponents(
        ppButton(`toggle:${a.id}`, `${a.away ? "🔴" : "🟢"} ${a.label}`.slice(0, 80), a.away ? ButtonStyle.Secondary : ButtonStyle.Success),
        ppButton(`edit:${a.id}`, "Edit", ButtonStyle.Secondary, "✏️").setDisabled(!admin),
        ppButton(`remove:${a.id}`, "Remove", ButtonStyle.Danger, "🗑️").setDisabled(!admin)
      )
    );
    rows.push(new ActionRowBuilder().addComponents(ppButton("add", "Add a PayPal account", ButtonStyle.Primary, "➕").setDisabled(!admin || list.length >= MAX_PAYPAL)));
    return { embeds: [embed], components: rows };
  }

  function ppModal(customId, title, account) {
    const input = (id, label, required, max, value) => {
      const field = new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(TextInputStyle.Short).setRequired(required).setMaxLength(max);
      if (value) field.setValue(value);
      return new ActionRowBuilder().addComponents(field);
    };
    return new ModalBuilder().setCustomId(customId).setTitle(title).addComponents(
      input("label", "Name (who owns it)", true, 20, account?.label),
      input("email", "PayPal email", true, 100, account?.email),
      input("holder", "Owner on Discord (@mention or ID, optional)", false, 60, account?.holderId)
    );
  }

  async function handlePaypalModal(interaction, parts, admin) {
    if (!admin) return reply(interaction, "❌ Only administrators can change the PayPal accounts.");
    const kind = parts[2]; // add | edit
    const label = interaction.fields.getTextInputValue("label").trim();
    const email = interaction.fields.getTextInputValue("email").trim();
    const holderRaw = interaction.fields.getTextInputValue("holder").trim();
    if (!label) return reply(interaction, "❌ Give the account a name.");
    if (!EMAIL.test(email)) return reply(interaction, "❌ That is not a valid email address.");
    const holderId = holderRaw ? holderRaw.match(/\d{15,25}/)?.[0] || "" : "";
    if (holderRaw && !holderId) return reply(interaction, "❌ Send the owner as an @mention or a numeric ID, or leave it empty.");

    const list = ppList();
    const duplicate = list.find((a) => a.email.toLowerCase() === email.toLowerCase() && a.id !== parts[3]);
    if (duplicate) return reply(interaction, `❌ **${duplicate.label}** already uses this email.`);

    if (kind === "add") {
      if (list.length >= MAX_PAYPAL) return reply(interaction, `❌ You can have at most ${MAX_PAYPAL} PayPal accounts.`);
      list.push({ id: `a${store.nextPaypal++}`, label, email, holderId, away: false });
    } else {
      const account = list.find((a) => a.id === parts[3]);
      if (!account) return reply(interaction, "❌ This account no longer exists.");
      Object.assign(account, { label, email, holderId });
    }
    saveStore();

    const view = paypalManagerView(true);
    if (interaction.isFromMessage?.()) await interaction.update(view);
    else await interaction.reply({ ...view, flags: ephemeral });
    await refreshChooseCards();
    return logLine(`💙 PayPal account ${kind === "add" ? "added" : "changed"}: **${label}** (by <@${interaction.user.id}>).`, true);
  }

  /* /paypal and its buttons (pp:...). Staff can open it and set accounts present / absent, administrators change the list. */
  async function handlePaypalAdmin(interaction) {
    if (!isStaff(interaction.member)) return reply(interaction, "❌ Staff only.");
    const admin = isAdmin(interaction.member);
    if (interaction.isChatInputCommand?.()) return interaction.reply({ ...paypalManagerView(admin), flags: ephemeral });

    const parts = String(interaction.customId || "").split(":"); // pp:action[:id]  |  pp:m:add  |  pp:m:edit:id
    if (interaction.isModalSubmit?.()) return handlePaypalModal(interaction, parts, admin);

    const [, action, id] = parts;
    const account = ppList().find((a) => a.id === id);
    const needAdmin = () => !admin && (reply(interaction, "❌ Only administrators can change the PayPal accounts."), true);
    const view = () => paypalManagerView(admin);

    switch (action) {
      case "add":
        if (needAdmin()) return;
        if (ppList().length >= MAX_PAYPAL) return reply(interaction, `❌ You can have at most ${MAX_PAYPAL} PayPal accounts.`);
        return interaction.showModal(ppModal("pp:m:add", "Add a PayPal account"));

      case "edit":
        if (needAdmin()) return;
        if (!account) return reply(interaction, "❌ This account no longer exists.");
        return interaction.showModal(ppModal(`pp:m:edit:${id}`, "Edit this PayPal account", account));

      case "toggle": {
        if (!account) return reply(interaction, "❌ This account no longer exists.");
        account.away = !account.away;
        saveStore();
        await interaction.update(view());
        if (account.away) {
          const waiting = ppWaiting(account).length;
          if (waiting) {
            await interaction.followUp({
              content: `⚠️ ${waiting} deal(s) are waiting for a payment on **${account.label}**. In each ticket, use **Staff tools → Switch PayPal account**.`,
              flags: ephemeral,
            });
          }
        }
        await refreshChooseCards();
        return logLine(`${account.away ? "🔴" : "🟢"} PayPal **${account.label}** set ${account.away ? "absent" : "present"} by <@${interaction.user.id}>.`, true);
      }

      case "remove": {
        if (needAdmin()) return;
        if (!account) return reply(interaction, "❌ This account no longer exists.");
        const running = ppActiveDeals(account).length;
        return interaction.update({
          embeds: [
            new EmbedBuilder()
              .setColor(COLORS.bad)
              .setTitle("🗑️  Remove this PayPal account?")
              .setDescription(`**${account.label}**  ·  \`${account.email}\`${running ? `\n\n${running} deal(s) in progress keep using it until they end.` : ""}`),
          ],
          components: [new ActionRowBuilder().addComponents(ppButton(`rm_yes:${id}`, "Yes, remove", ButtonStyle.Danger), ppButton("rm_no", "Cancel"))],
        });
      }

      case "rm_yes": {
        if (needAdmin()) return;
        store.paypal = ppList().filter((a) => a.id !== id);
        saveStore();
        await interaction.update(view());
        await refreshChooseCards();
        return logLine(`🗑️ PayPal account **${account?.label || id}** removed by <@${interaction.user.id}>.`, true);
      }

      case "rm_no":
        return interaction.update(view());
    }
  }

  /* ---------- blockchain watcher ---------- */

  async function checkDeal(deal) {
    const utxos = await getUtxos(deal.address);
    if (!utxos.length) return;
    const tip = await getTipHeight();

    deal.paymentTxids = [...new Set(utxos.map((u) => u.txid))];
    const seenSat = utxos.reduce((sum, u) => sum + u.value, 0);
    const confirmedUtxos = utxos.filter((u) => confirmationsOf(u, tip) >= cfg.confirmations);
    const confirmedSat = confirmedUtxos.reduce((sum, u) => sum + u.value, 0);
    const minConf = Math.min(...utxos.map((u) => confirmationsOf(u, tip)));

    const before = `${deal.state}|${deal.seenSat}|${deal.confirmations}`;
    deal.seenSat = seenSat;
    deal.confirmations = minConf;

    if (confirmedSat >= deal.amountSat) {
      deal.state = "funded";
      deal.receivedSat = confirmedSat;
      saveStore();
      await refreshPaymentCard(deal);
      await advance(deal, { ping: [deal.receiverId, deal.senderId] });
      await logLine(`💰 Deal #${deal.n} funded: ${satToLtc(confirmedSat)} LTC (<#${deal.channelId}>).`);
      return;
    }

    if (deal.state === "awaiting_payment") {
      deal.state = "confirming";
      saveStore();
      await refreshMain(deal);
      await notify(deal, {
        title: tr(deal, "👀  Payment spotted", "👀  Paiement détecté"),
        body: tr(
          deal,
          `**${satToLtc(seenSat)} LTC** seen on the deposit address.\nThe confirmations are tracked live in the **payment card** above.`,
          `**${satToLtc(seenSat)} LTC** vus sur l'adresse de dépôt.\nLes confirmations sont suivies en direct sur la **carte de paiement** au-dessus.`
        ),
        color: 0xf57c00,
        ping: [deal.senderId, deal.receiverId],
      });
      return;
    }

    if (`${deal.state}|${deal.seenSat}|${deal.confirmations}` !== before) {
      saveStore();
      await refreshMain(deal);
    }

    if (confirmedSat > 0 && confirmedSat === seenSat && !deal.shortWarned) {
      deal.shortWarned = true;
      saveStore();
      await notify(deal, {
        title: tr(deal, "⚠️  Payment too small", "⚠️  Paiement trop faible"),
        body: tr(
          deal,
          `The confirmed payment is **${satToLtc(confirmedSat)} LTC** but the deal is **${satToLtc(deal.amountSat)} LTC**.\n\n📤 ${mention(deal.senderId)} send the missing **${satToLtc(deal.amountSat - confirmedSat)} LTC** to the same address,\nor ${staffPing(deal)} can refund it.`,
          `Le paiement confirmé est de **${satToLtc(confirmedSat)} LTC** mais le deal est de **${satToLtc(deal.amountSat)} LTC**.\n\n📤 ${mention(deal.senderId)} envoie les **${satToLtc(deal.amountSat - confirmedSat)} LTC** manquants à la même adresse,\nou ${staffPing(deal)} peut rembourser.`
        ),
        color: COLORS.bad,
        ping: [deal.senderId],
      });
    }
  }

  let ticking = false;
  async function watcherTick() {
    if (ticking) return;
    ticking = true;
    try {
      for (const deal of Object.values(store.deals)) {
        if (isPaypal(deal) || (deal.state !== "awaiting_payment" && deal.state !== "confirming")) continue;
        deal.lastCheck = Date.now();
        await withLock(deal.channelId, () => checkDeal(deal)).catch((error) =>
          console.error(`⚠️ Middleman: check failed for deal #${deal.n}:`, error?.message || error)
        );
        // refresh the card now and then so "Last check" stays alive (about once a minute)
        if (["awaiting_payment", "confirming"].includes(deal.state) && Date.now() - (deal.lastRefresh || 0) > 55000) {
          await refreshPaymentCard(deal).catch(() => {});
        }
      }
    } finally {
      ticking = false;
    }
  }

  /* ---------- sending funds (payout or refund) ---------- */

  async function sweep(deal, toAddress) {
    const tip = await getTipHeight();
    const utxos = (await getUtxos(deal.address)).filter((u) => confirmationsOf(u, tip) >= cfg.confirmations);
    const feeRate = await getFeeRate();
    const tx = buildSweepTx({ index: deal.index, utxos, toAddress, feeRate });
    const txid = await broadcast(tx.hex);
    return { ...tx, txid };
  }

  /* ---------- interactions ---------- */

  /* Called by index.js right after a "middleman" ticket channel was created. */
  async function openDeal(channel, user, method = "ltc", lang = "en", tierId = "") {
    const L = { lang: lang === "fr" ? "fr" : "en" };
    if (!enabled) {
      await channel.send(tr(L, "❌ The middleman is not configured yet (MM_SEED is missing). Staff has been notified in this ticket.", "❌ Le middleman n'est pas encore configuré (MM_SEED manque). Le staff est prévenu dans ce ticket."));
      return false;
    }
    if (method === "paypal" && !paypalStatus().available) {
      await channel.send(
        paypalStatus().configured
          ? tr(L, "❌ No PayPal account is available right now (everyone is absent). Staff has been notified in this ticket.", "❌ Aucun compte PayPal n'est disponible pour le moment (tout le monde est absent). Le staff est prévenu dans ce ticket.")
          : tr(L, "❌ PayPal is not set up yet: an administrator adds an account with `/paypal`. Staff has been notified in this ticket.", "❌ PayPal n'est pas encore configuré : un administrateur ajoute un compte avec `/paypal`. Le staff est prévenu dans ce ticket.")
      );
      return false;
    }

    const n = store.nextDeal++;
    const deal = {
      n,
      channelId: channel.id,
      messageId: "",
      userA: user.id,
      userB: null,
      lang: L.lang,
      tier: tierOf(tierId),
      method: method === "paypal" ? "paypal" : "ltc",
      amountCents: 0,
      currency: "",
      senderId: null,
      receiverId: null,
      amountSat: 0,
      state: "partner",
      frozen: false,
      index: null,
      address: "",
      seenSat: 0,
      confirmations: 0,
      receivedSat: 0,
      createdAt: Date.now(),
    };
    store.deals[channel.id] = deal;

    const message = await channel.send({
      content: mention(deal.userA),
      ...render(deal),
      allowedMentions: { users: [deal.userA] },
    });
    deal.messageId = message.id;
    saveStore();

    await logLine(`🆕 Middleman deal #${n} opened by <@${deal.userA}> (<#${channel.id}>)${deal.tier ? `, range ${deal.tier.label}` : ""}.`);
    return true;
  }

  /* Counts a finished deal for the panel statistics (kept even after the ticket is closed). */
  function recordStat(deal, outcome) {
    store.stats = store.stats && typeof store.stats === "object" ? store.stats : {};
    const key = isPaypal(deal) ? "paypal" : "ltc";
    const m = (store.stats[key] = { done: 0, refunded: 0, sat: 0, usd: 0, eur: 0, ...(store.stats[key] || {}) });
    if (outcome === "refunded") {
      m.refunded++;
      return;
    }
    m.done++;
    if (isPaypal(deal)) m[deal.currency === "EUR" ? "eur" : "usd"] += deal.amountCents || 0;
    else m.sat += deal.amountSat || 0;
  }

  /* Live numbers for a panel: deals done, in progress, and the volume handled. */
  function panelStats(method) {
    const key = method === "paypal" ? "paypal" : "ltc";
    const m = { done: 0, refunded: 0, sat: 0, usd: 0, eur: 0, ...((store.stats || {})[key] || {}) };
    const active = Object.values(store.deals).filter((d) => isPaypal(d) === (key === "paypal") && !FINAL.has(d.state)).length;
    const volume = key === "paypal" ? [m.usd ? `$${(m.usd / 100).toFixed(2)}` : "", m.eur ? `€${(m.eur / 100).toFixed(2)}` : ""].filter(Boolean).join(" + ") || "$0.00" : `${satToLtc(m.sat)} LTC`;
    return { done: m.done, refunded: m.refunded, active, volume };
  }

  /* Rules shown on the panel buttons (how much, how many confirmations). */
  function panelInfo() {
    return {
      confirmations: cfg.confirmations,
      minLtc: satToLtc(cfg.minSat),
      paypalMin: fmtFiat(cfg.paypalMinCents, cfg.paypalCurrency),
      paypalNote: cfg.paypalNote,
    };
  }

  /* Forget a finished deal when its ticket is closed. */
  function forget(channelId) {
    if (store.deals[channelId] && !blocksClose(channelId)) {
      delete store.deals[channelId];
      saveStore();
    }
  }

  /* True while a deal still holds (or may hold) funds: the ticket must not be closed then. */
  function blocksClose(channelId) {
    const deal = store.deals[channelId];
    if (!deal) return false;
    if (["confirming", "funded", "released", "payout_pending", "paying"].includes(deal.state)) return true;
    return deal.state === "awaiting_payment" && (deal.seenSat > 0 || Boolean(deal.paidClaimed));
  }

  /* Error texts that come from the Litecoin code, in the language of the ticket. */
  function errText(deal, message) {
    const m = String(message || "");
    if (!isFr(deal)) return m;
    if (/Network fee too high/.test(m)) return "Frais réseau trop élevés. Réessaie plus tard.";
    if (/too small to be sent/.test(m)) return "Le montant est trop petit pour être envoyé après les frais réseau.";
    if (/No funds to send/.test(m)) return "Aucun fonds à envoyer.";
    return m;
  }

  async function handleButton(interaction, deal, action, arg, extra) {
    const T = (en, fr) => tr(deal, en, fr);
    const user = interaction.user;
    const staff = staffFor(deal, interaction.member);
    const participant = isParticipant(deal, user.id);

    const needParticipant = () => !participant && !staff && (reply(interaction, T("❌ You are not part of this deal.", "❌ Tu ne fais pas partie de ce deal.")), true);
    const needStaff = () => !staff && (reply(interaction, T("❌ Staff only.", "❌ Réservé au staff.")), true);
    const frozenBlock = () => deal.frozen && (reply(interaction, T("🧊 This deal is frozen. Wait for staff.", "🧊 Ce deal est gelé. Attends le staff.")), true);

    switch (action) {
      case "partner": {
        if (user.id !== deal.userA) return reply(interaction, T("❌ Only the person who opened the ticket can add the other person.", "❌ Seule la personne qui a ouvert le ticket peut ajouter l'autre personne."));
        if (deal.state !== "partner") return reply(interaction, T("❌ The other person was already added.", "❌ L'autre personne a déjà été ajoutée."));
        return interaction.reply({
          flags: ephemeral,
          content: T("👤 **Who do you trade with?** Pick the person in the list.", "👤 **Avec qui échanges-tu ?** Choisis la personne dans la liste."),
          components: [new ActionRowBuilder().addComponents(new UserSelectMenuBuilder().setCustomId("mm:pickpartner").setPlaceholder(T("Search a member", "Cherche un membre")).setMinValues(1).setMaxValues(1))],
        });
      }

      case "role": {
        if (!participant) return reply(interaction, T("❌ You are not part of this deal.", "❌ Tu ne fais pas partie de ce deal."));
        if (deal.state !== "roles") return reply(interaction, T("❌ Roles are already set.", "❌ Les rôles sont déjà choisis."));
        const other = arg === "sender" ? "receiver" : "sender";
        if (deal[`${arg}Id`] && deal[`${arg}Id`] !== user.id) {
          return reply(interaction, T(`❌ The ${arg} role is already taken by the other person.`, `❌ Le rôle ${words(deal)[arg].toLowerCase()} est déjà pris par l'autre personne.`));
        }
        if (deal[`${other}Id`] === user.id) deal[`${other}Id`] = null;
        deal[`${arg}Id`] = user.id;
        const ready = Boolean(deal.senderId && deal.receiverId);
        if (ready) deal.state = "amount";
        saveStore();
        if (!ready) return interaction.update(render(deal)); // still choosing: this card updates in place
        await interaction.deferUpdate();
        return advance(deal, { summary: T(`✅  **Roles**  ·  📤 ${mention(deal.senderId)}  ·  📥 ${mention(deal.receiverId)}`, `✅  **Rôles**  ·  📤 ${mention(deal.senderId)}  ·  📥 ${mention(deal.receiverId)}`), ping: [deal.senderId] });
      }

      case "amount": {
        if (!["amount", "amount_confirm"].includes(deal.state)) return reply(interaction, T("❌ The amount can no longer be changed.", "❌ Le montant ne peut plus être modifié."));
        if (user.id !== deal.senderId) return reply(interaction, T("❌ Only the LTC sender sets the amount.", "❌ Seul l'expéditeur des LTC fixe le montant."));
        if (isPaypal(deal) && arg !== "USD" && arg !== "EUR") {
          return interaction.reply({
            flags: ephemeral,
            content: T("💱 **Which currency?**", "💱 **Quelle devise ?**"),
            components: [new ActionRowBuilder().addComponents(button("amount:USD", T("Dollars ($)", "Dollars ($)"), ButtonStyle.Primary, "💵"), button("amount:EUR", T("Euros (€)", "Euros (€)"), ButtonStyle.Primary, "💶"))],
          });
        }
        const cur = isPaypal(deal) ? arg : "";
        const modal = new ModalBuilder().setCustomId(isPaypal(deal) ? `mm:m:amount:${cur}` : "mm:m:amount").setTitle(T("Amount to send", "Montant à envoyer"))
          .addComponents(new ActionRowBuilder().addComponents(
            isPaypal(deal)
              ? new TextInputBuilder().setCustomId("value").setLabel(T(`Amount in ${cur}`, `Montant en ${cur}`)).setPlaceholder(`5${CUR[cur]}`).setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(24)
              : new TextInputBuilder().setCustomId("value").setLabel(T("Amount: 5$ / 5€ / 0.25 LTC", "Montant : 5$ / 5€ / 0.25 LTC")).setPlaceholder(T("0.01   (I will ask: dollars or LTC?)", "0.01   (je demanderai : dollars ou LTC ?)")).setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(24)
          ));
        return interaction.showModal(modal);
      }

      case "confirm_amount": {
        if (deal.state !== "amount_confirm") return reply(interaction, T("❌ Nothing to confirm right now.", "❌ Rien à confirmer pour le moment."));
        if (user.id !== deal.receiverId) return reply(interaction, T("❌ Only the LTC receiver confirms the amount.", "❌ Seul le destinataire des LTC confirme le montant."));
        if (isPaypal(deal)) {
          deal.ref = deal.ref || makeRef(deal);
        } else if (!deal.address) {
          deal.index = store.nextIndex++;
          deal.address = addressOf(deal.index);
        }
        deal.state = isPaypal(deal) ? "choose_pp" : "awaiting_payment";
        saveStore();
        if (deal.messageId && interaction.message?.id === deal.messageId) {
          await interaction.deferUpdate(); // an old card carried the button: fold it
          await foldStepCard(deal, T("✅  **Amount confirmed**", "✅  **Montant confirmé**"));
        } else {
          deal.amountMsgId = "";
          await interaction.update({ embeds: [amountCard(deal, "confirmed", user.id)], components: [] });
        }
        if (isPaypal(deal)) return advance(deal, { ping: [staffPing(deal)] }); // a staff member now gives their PayPal
        return postPaymentCard(deal);
      }

      case "staffpp": {
        if (needStaff()) return;
        if (!isPaypal(deal) || deal.state !== "choose_pp") return reply(interaction, T("❌ Nothing to do right now.", "❌ Rien à faire pour le moment."));
        if (isParticipant(deal, user.id)) return reply(interaction, T("❌ The two people of the deal cannot give the PayPal. A staff member does.", "❌ Les deux personnes du deal ne peuvent pas donner le PayPal. C'est un staff."));
        return interaction.showModal(
          new ModalBuilder().setCustomId("mm:m:staffpp").setTitle(T("Your PayPal", "Ton PayPal")).addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder().setCustomId("value").setLabel(T("PayPal email that receives the payment", "Email PayPal qui reçoit le paiement")).setStyle(TextInputStyle.Short).setRequired(true).setMinLength(5).setMaxLength(100)
            )
          )
        );
      }

      case "release": {
        if (user.id !== deal.senderId) return reply(interaction, T("❌ Only the LTC sender can release the funds.", "❌ Seul l'expéditeur des LTC peut libérer les fonds."));
        if (deal.state !== "funded") return reply(interaction, T("❌ The funds are not ready to be released.", "❌ Les fonds ne sont pas prêts à être libérés."));
        if (frozenBlock()) return;
        return interaction.reply({
          flags: ephemeral,
          content: T("⚠️ Release the funds **only if you received what was agreed**. This cannot be undone.", "⚠️ Libère les fonds **seulement si tu as bien reçu ce qui était convenu**. C'est irréversible."),
          components: [new ActionRowBuilder().addComponents(button("release_yes", T("Yes, I received it", "Oui, j'ai tout reçu"), ButtonStyle.Success), button("release_no", T("No", "Non"), ButtonStyle.Secondary))],
        });
      }

      case "pick": {
        if (user.id !== deal.senderId) return reply(interaction, T("❌ Only the LTC sender sets the amount.", "❌ Seul l'expéditeur des LTC fixe le montant."));
        if (!["amount", "amount_confirm"].includes(deal.state)) return reply(interaction, T("❌ The amount can no longer be changed.", "❌ Le montant ne peut plus être modifié."));
        if ((arg !== "usd" && arg !== "ltc") || !parseAmountInput(extra)?.bare) return reply(interaction, T("❌ Invalid choice.", "❌ Choix invalide."));
        await interaction.update({ content: T("⏳ Setting the amount…", "⏳ Enregistrement du montant…"), components: [] });
        const outcome = await withLock(deal.channelId, () => setDealAmount(deal, arg === "usd" ? `${extra}$` : `${extra} ltc`));
        return interaction.editReply({
          content: outcome.error ? `❌ ${outcome.error}` : T("✅ Sent to the receiver for confirmation.", "✅ Envoyé au destinataire pour confirmation."),
          components: [],
        });
      }

      case "copy": {
        if (user.id !== deal.senderId && !staff) return reply(interaction, T("❌ Only the sender needs the payment details.", "❌ Seul l'expéditeur a besoin des infos de paiement."));
        if (!["awaiting_payment", "confirming"].includes(deal.state)) return reply(interaction, T("❌ There is nothing to pay right now.", "❌ Il n'y a rien à payer pour le moment."));
        if (isPaypal(deal)) {
          await interaction.reply({ content: deal.ppEmail, flags: ephemeral });
          await interaction.followUp({ content: (deal.amountCents / 100).toFixed(2), flags: ephemeral });
          await interaction.followUp({ content: deal.ref, flags: ephemeral });
          return interaction.followUp({
            content: T(
              `📋 **Tap and hold** a message above, then **Copy Text**.\n1️⃣ the **PayPal email**   2️⃣ the **amount** (${deal.currency})   3️⃣ the **reference** to write in the PayPal note`,
              `📋 **Appuie longuement** sur un message ci-dessus, puis **Copier le texte**.\n1️⃣ l'**email PayPal**   2️⃣ le **montant** (${deal.currency})   3️⃣ la **référence** à écrire dans la note PayPal`
            ),
            flags: ephemeral,
          });
        }
        // one value per message so "Copy Text" on mobile copies exactly that value
        await interaction.reply({ content: deal.address, flags: ephemeral });
        await interaction.followUp({ content: satToLtc(deal.amountSat), flags: ephemeral });
        return interaction.followUp({
          content: T(
            "📋 **Tap and hold** a message above, then **Copy Text**.\n1️⃣ the **address**   2️⃣ the **amount** in LTC\nSend exactly that amount to that address.",
            "📋 **Appuie longuement** sur un message ci-dessus, puis **Copier le texte**.\n1️⃣ l'**adresse**   2️⃣ le **montant** en LTC\nEnvoie exactement ce montant à cette adresse."
          ),
          flags: ephemeral,
        });
      }

      case "decline_amount": {
        if (deal.state !== "amount_confirm") return reply(interaction, T("❌ Nothing to decline right now.", "❌ Rien à refuser pour le moment."));
        if (user.id !== deal.receiverId) return reply(interaction, T("❌ Only the LTC receiver can decline the amount.", "❌ Seul le destinataire des LTC peut refuser le montant."));
        const declined = { ...deal };
        deal.state = "amount";
        deal.amountSat = 0;
        deal.quote = null;
        deal.amountMsgId = "";
        saveStore();
        await interaction.update({ embeds: [amountCard(declined, "declined", user.id)], components: [] });
        return advance(deal, { ping: [deal.senderId], notice: T(`❌  ${mention(user.id)} declined the previous amount.`, `❌  ${mention(user.id)} a refusé le montant précédent.`) });
      }

      case "paid": {
        if (!isPaypal(deal) || deal.state !== "awaiting_payment") return reply(interaction, T("❌ Nothing to confirm right now.", "❌ Rien à confirmer pour le moment."));
        if (user.id !== deal.senderId) return reply(interaction, T("❌ Only the payer can say the payment was sent.", "❌ Seul le payeur peut dire que le paiement est envoyé."));
        if (frozenBlock()) return;
        if (deal.paidClaimed) return reply(interaction, T("Staff was already notified.", "Le staff a déjà été prévenu."));
        deal.paidClaimed = true;
        saveStore();
        await ack(interaction, deal);
        await notify(deal, {
          title: T("💸  Payment sent?", "💸  Paiement envoyé ?"),
          body: T(
            `${mention(user.id)} says the PayPal payment is sent.\n\n${staffPing(deal)} check PayPal for **${fmtFiat(deal.amountCents, deal.currency)}** with the reference \`${deal.ref}\`, then open **Staff tools → Payment received**.`,
            `${mention(user.id)} dit que le paiement PayPal est envoyé.\n\n${staffPing(deal)} vérifiez PayPal : **${fmtFiat(deal.amountCents, deal.currency)}** avec la référence \`${deal.ref}\`, puis ouvrez **Outils staff → Paiement reçu**.`
          ),
          color: 0xf57c00,
          ping: [staffPing(deal), deal.ppHolder],
        });
        return logLine(`💸 Deal #${deal.n}: payer says PayPal ${fmtFiat(deal.amountCents, deal.currency)} sent, ref ${deal.ref} (<#${deal.channelId}>).`);
      }

      case "mark_paid": {
        if (needStaff()) return;
        if (!isPaypal(deal) || deal.state !== "awaiting_payment") return reply(interaction, T("❌ Nothing to confirm right now.", "❌ Rien à confirmer pour le moment."));
        deal.state = "funded";
        saveStore();
        await ack(interaction, deal, false);
        await refreshPaymentCard(deal);
        await advance(deal, { ping: [deal.receiverId, deal.senderId] });
        return logLine(`💙 Deal #${deal.n}: PayPal payment verified by <@${user.id}> (${fmtFiat(deal.amountCents, deal.currency)}).`);
      }

      case "ppick": {
        if (needStaff()) return;
        if (!isPaypal(deal) || deal.state !== "choose_pp") return reply(interaction, T("❌ Nothing to choose right now.", "❌ Rien à choisir pour le moment."));
        const account = ppList().find((a) => a.id === arg);
        if (!account || account.away) {
          await reply(interaction, T("❌ This PayPal account is no longer available. The list was refreshed.", "❌ Ce compte PayPal n'est plus disponible. La liste a été actualisée."));
          return refreshMain(deal);
        }
        assignPaypal(deal, account);
        deal.state = "awaiting_payment";
        saveStore();
        await interaction.deferUpdate();
        await foldStepCard(deal, T(`✅  **PayPal account**  ·  **${account.label}** chosen by ${mention(user.id)}`, `✅  **Compte PayPal**  ·  **${account.label}** choisi par ${mention(user.id)}`));
        await postPaymentCard(deal);
        return logLine(`💙 Deal #${deal.n}: PayPal account ${account.label} chosen by <@${user.id}>.`);
      }

      case "switch_pp": {
        if (needStaff()) return;
        if (!isPaypal(deal) || deal.state !== "awaiting_payment") return reply(interaction, T("❌ Nothing to change right now.", "❌ Rien à changer pour le moment."));
        if (deal.paidClaimed) return reply(interaction, T("❌ The payer says it is already paid: check PayPal first.", "❌ Le payeur dit avoir déjà payé : vérifie d'abord PayPal."));
        const others = ppList().filter((a) => !a.away && a.id !== deal.ppId).slice(0, 4);
        if (!others.length) return reply(interaction, T("❌ No other PayPal account is available.", "❌ Aucun autre compte PayPal n'est disponible."));
        return interaction.reply({
          content: T("🔁 Which PayPal account should this deal use instead?", "🔁 Quel compte PayPal ce deal doit-il utiliser à la place ?"),
          components: [new ActionRowBuilder().addComponents(others.map((a) => button(`ppswitch:${a.id}`, a.label.slice(0, 80), ButtonStyle.Primary, "💙")))],
          flags: ephemeral,
        });
      }

      case "ppswitch": {
        if (needStaff()) return;
        if (!isPaypal(deal) || deal.state !== "awaiting_payment") return interaction.update({ content: T("❌ Nothing to change right now.", "❌ Rien à changer pour le moment."), components: [] });
        if (deal.paidClaimed) return interaction.update({ content: T("❌ The payer says it is already paid: check PayPal first.", "❌ Le payeur dit avoir déjà payé : vérifie d'abord PayPal."), components: [] });
        const account = ppList().find((a) => a.id === arg);
        if (!account || account.away || account.id === deal.ppId) return interaction.update({ content: T("❌ This PayPal account is not available.", "❌ Ce compte PayPal n'est pas disponible."), components: [] });
        assignPaypal(deal, account);
        saveStore();
        await interaction.update({ content: T(`✅ This deal now uses **${account.label}**.`, `✅ Ce deal utilise maintenant **${account.label}**.`), components: [] });
        await refreshPaymentCard(deal);
        return notify(deal, {
          title: T("🔁  PayPal account changed", "🔁  Compte PayPal changé"),
          body: T(
            `Please pay to the **new** account shown in the payment card: **${account.label}**.\nDo not use the previous one.`,
            `Paie sur le **nouveau** compte indiqué sur la carte de paiement : **${account.label}**.\nN'utilise pas l'ancien.`
          ),
          color: 0xf57c00,
          ping: [deal.senderId],
        });
      }

      case "payout_sent": {
        if (needStaff()) return;
        if (!isPaypal(deal) || deal.state !== "payout_pending") return reply(interaction, T("❌ Nothing to confirm right now.", "❌ Rien à confirmer pour le moment."));
        return interaction.showModal(noteModal("mm:m:payout_sent", T("Payout sent", "Versement envoyé"), T("PayPal transaction ID (optional)", "ID de transaction PayPal (facultatif)")));
      }

      case "release_no":
        return interaction.update({ content: T("Cancelled, nothing was released.", "Annulé, rien n'a été libéré."), components: [] });

      case "release_yes": {
        if (user.id !== deal.senderId) return reply(interaction, T("❌ Only the LTC sender can release the funds.", "❌ Seul l'expéditeur des LTC peut libérer les fonds."));
        if (deal.state !== "funded" || deal.frozen) return interaction.update({ content: T("❌ Not possible right now.", "❌ Impossible pour le moment."), components: [] });
        deal.state = "released";
        saveStore();
        await interaction.update({ content: T("✅ Released.", "✅ Libéré."), components: [] });
        return advance(deal, {
          summary: T(`✅  **Delivery confirmed**  ·  ${mention(deal.senderId)} released the funds`, `✅  **Livraison confirmée**  ·  ${mention(deal.senderId)} a libéré les fonds`),
          ping: [deal.receiverId],
        });
      }

      case "payout": {
        if (user.id !== deal.receiverId) return reply(interaction, T("❌ Only the LTC receiver can enter the payout address.", "❌ Seul le destinataire des LTC peut entrer l'adresse de versement."));
        if (deal.state !== "released") return reply(interaction, T("❌ The funds were not released yet.", "❌ Les fonds n'ont pas encore été libérés."));
        if (frozenBlock()) return;
        return interaction.showModal(
          isPaypal(deal) ? emailModal(deal) : addressModal("mm:m:payout", T("Where should we send the LTC?", "Où envoyer les LTC ?"), T("Your Litecoin address", "Ton adresse Litecoin"))
        );
      }

      case "dispute": {
        if (needParticipant()) return;
        if (deal.frozen) return reply(interaction, T("Already frozen.", "Déjà gelé."));
        deal.frozen = true;
        saveStore();
        await ack(interaction, deal);
        await notify(deal, {
          title: T("🚨  Staff called", "🚨  Staff appelé"),
          body: T(
            `${mention(user.id)} called staff on deal #${deal.n}.\nThe deal is **frozen** until staff decides.`,
            `${mention(user.id)} a appelé le staff sur le deal #${deal.n}.\nLe deal est **gelé** jusqu'à la décision du staff.`
          ),
          color: COLORS.bad,
          ping: [staffPing(deal)],
        });
        return logLine(`🚨 Deal #${deal.n} frozen by <@${user.id}> (<#${deal.channelId}>).`);
      }

      case "staff": {
        if (needStaff()) return;
        const rows = staffComponents(deal);
        if (!rows.length) return reply(interaction, T("Nothing to do for staff right now.", "Rien à faire pour le staff pour le moment."));
        return interaction.reply({ content: T(`🛠️ **Staff tools** · deal #${deal.n}`, `🛠️ **Outils staff** · deal #${deal.n}`), components: rows, flags: ephemeral });
      }

      case "unfreeze": {
        if (needStaff()) return;
        deal.frozen = false;
        saveStore();
        await ack(interaction, deal);
        return notify(deal, {
          title: T("🧊  Deal unfrozen", "🧊  Deal dégelé"),
          body: T(`Unfrozen by ${mention(user.id)}. The deal can continue.`, `Dégelé par ${mention(user.id)}. Le deal peut continuer.`),
          color: COLORS.info,
        });
      }

      case "force_release": {
        if (needStaff()) return;
        if (deal.state !== "funded") return reply(interaction, T("❌ Funds are not in a releasable state.", "❌ Les fonds ne sont pas dans un état libérable."));
        deal.state = "released";
        deal.frozen = false;
        saveStore();
        await ack(interaction, deal, false);
        await advance(deal, { summary: T(`⚖️  **Released by staff**  ·  ${mention(user.id)}`, `⚖️  **Libéré par le staff**  ·  ${mention(user.id)}`), ping: [deal.receiverId] });
        return logLine(`⚖️ Deal #${deal.n} force-released by <@${user.id}>.`);
      }

      case "refund": {
        if (needStaff()) return;
        if (isPaypal(deal)) {
          if (!["funded", "released", "payout_pending"].includes(deal.state)) return reply(interaction, T("❌ Nothing to refund.", "❌ Rien à rembourser."));
          return interaction.showModal(noteModal("mm:m:refund_pp", T("Refund the payer", "Rembourser le payeur"), T("PayPal refund transaction ID (optional)", "ID du remboursement PayPal (facultatif)")));
        }
        if (!["confirming", "funded", "released"].includes(deal.state)) return reply(interaction, T("❌ Nothing to refund.", "❌ Rien à rembourser."));
        return interaction.showModal(addressModal("mm:m:refund", T("Refund address of the sender", "Adresse de remboursement de l'expéditeur"), T("Sender's Litecoin address", "Adresse Litecoin de l'expéditeur")));
      }

      case "cancel": {
        if (needParticipant()) return;
        if (!["partner", "roles", "amount", "amount_confirm", "choose_pp", "awaiting_payment"].includes(deal.state) || (isPaypal(deal) && deal.paidClaimed)) {
          return reply(interaction, T("❌ This deal can no longer be cancelled here. Call staff.", "❌ Ce deal ne peut plus être annulé ici. Appelle le staff."));
        }
        await closeAmountCard(deal, "superseded");
        deal.state = "cancelled";
        saveStore();
        await ack(interaction, deal, false);
        await refreshPaymentCard(deal);
        return advance(deal, { summary: T(`✖️  **Cancelled**  ·  by ${mention(user.id)}`, `✖️  **Annulé**  ·  par ${mention(user.id)}`) });
      }

      case "close": {
        if (needStaff()) return;
        if (!FINAL.has(deal.state)) return reply(interaction, T("❌ The deal is not finished.", "❌ Le deal n'est pas terminé."));
        await interaction.deferUpdate().catch(() => {}); // acknowledged with no message: the channel is gone right away
        delete store.deals[deal.channelId];
        saveStore();
        return interaction.channel?.delete().catch((error) => console.error("⚠️ Could not delete the ticket:", error?.message || error));
      }
    }
  }

  const emailModal = (deal) =>
    new ModalBuilder().setCustomId("mm:m:payout").setTitle(tr(deal, "Where should staff pay you?", "Où le staff doit-il te payer ?")).addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId("value").setLabel(tr(deal, "Your PayPal email", "Ton email PayPal")).setStyle(TextInputStyle.Short).setRequired(true).setMinLength(5).setMaxLength(100)
      )
    );

  const noteModal = (id, title, label) =>
    new ModalBuilder().setCustomId(id).setTitle(title).addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId("value").setLabel(label).setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(100)
      )
    );

  function addressModal(id, title, label) {
    return new ModalBuilder().setCustomId(id).setTitle(title).addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId("value").setLabel(label).setStyle(TextInputStyle.Short).setRequired(true).setMinLength(20).setMaxLength(110)
      )
    );
  }

  /* The person is picked in a user menu (an @mention typed in a text box is not recognised by Discord). */
  async function handlePartnerPick(interaction, deal) {
    const T = (en, fr) => tr(deal, en, fr);
    const user = interaction.user;
    if (user.id !== deal.userA || deal.state !== "partner") return interaction.update({ content: T("❌ Not possible right now.", "❌ Impossible pour le moment."), components: [] });
    const id = interaction.values?.[0];
    if (!id) return;
    if (id === user.id) return interaction.update({ content: T("❌ You cannot trade with yourself. Pick someone else.", "❌ Tu ne peux pas échanger avec toi-même. Choisis quelqu'un d'autre."), components: interaction.message?.components || [] });
    const member = await interaction.guild.members.fetch(id).catch(() => null);
    if (!member || member.user.bot) {
      return interaction.update({ content: T("❌ I could not find that person in this server (bots are not allowed).", "❌ Je ne trouve pas cette personne sur ce serveur (les bots ne sont pas autorisés)."), components: interaction.message?.components || [] });
    }
    await interaction.channel.permissionOverwrites.edit(id, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true });
    deal.userB = id;
    deal.state = "roles";
    saveStore();
    await interaction.update({ content: T(`✅ Added ${mention(id)}.`, `✅ ${mention(id)} ajouté.`), components: [] });
    return advance(deal, { summary: T(`✅  **Partner added**  ·  ${mention(id)}`, `✅  **Partenaire ajouté**  ·  ${mention(id)}`), ping: [deal.userA, id] });
  }

  async function handleModal(interaction, deal, kind, arg) {
    const T = (en, fr) => tr(deal, en, fr);
    const user = interaction.user;
    const value = interaction.fields.getTextInputValue("value").trim();

    if (kind === "partner") {
      if (user.id !== deal.userA || deal.state !== "partner") return reply(interaction, T("❌ Not possible right now.", "❌ Impossible pour le moment."));
      const id = value.match(/\d{15,25}/)?.[0];
      if (!id) return reply(interaction, T("❌ Send an @mention or the numeric user ID.", "❌ Envoie une @mention ou l'ID numérique de l'utilisateur."));
      if (id === user.id) return reply(interaction, T("❌ You cannot trade with yourself.", "❌ Tu ne peux pas échanger avec toi-même."));
      const member = await interaction.guild.members.fetch(id).catch(() => null);
      if (!member || member.user.bot) {
        return reply(interaction, T("❌ I could not find that person in this server (bots are not allowed).", "❌ Je ne trouve pas cette personne sur ce serveur (les bots ne sont pas autorisés)."));
      }
      await interaction.channel.permissionOverwrites.edit(id, {
        ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true,
      });
      deal.userB = id;
      deal.state = "roles";
      saveStore();
      await interaction.deferUpdate();
      return advance(deal, { summary: T(`✅  **Partner added**  ·  ${mention(id)}`, `✅  **Partenaire ajouté**  ·  ${mention(id)}`), ping: [deal.userA, id] });
    }

    if (kind === "amount") {
      if (user.id !== deal.senderId || !["amount", "amount_confirm"].includes(deal.state)) return reply(interaction, T("❌ Not possible right now.", "❌ Impossible pour le moment."));
      const parsed = isPaypal(deal) ? null : parseAmountInput(value);
      if (!isPaypal(deal) && !parsed) {
        return reply(interaction, T("❌ Invalid amount. Examples: `5$` (dollars), `5€` (euros), `0.25 ltc`.", "❌ Montant invalide. Exemples : `5$` (dollars), `5€` (euros), `0.25 ltc`."));
      }

      if (parsed?.bare) {
        // "0.01" alone is ambiguous: show both readings side by side and let the sender pick
        await interaction.deferReply({ flags: ephemeral });
        const prices = await getLtcPrice().catch(() => null);
        const asLtc = ltcToSat(parsed.value);
        const dollarSat = prices ? Math.round((Number(parsed.value) / prices.usd) * SAT_PER_LTC) : 0;
        const dollarLabel = prices ? `$${parsed.value}  =  ${satToLtc(dollarSat)} LTC` : `$${parsed.value} ${T("(price unavailable)", "(cours indisponible)")}`;
        const ltcLabel = asLtc
          ? `${parsed.value} LTC${prices ? `  (≈ $${fmtMoney((asLtc / SAT_PER_LTC) * prices.usd)})` : ""}`
          : T("invalid LTC amount", "montant LTC invalide");
        return interaction.editReply({
          content: T(
            `**${parsed.value}** what do you mean?\nPick one, the receiver then confirms it.`,
            `**${parsed.value}** qu'est-ce que tu veux dire ?\nChoisis, le destinataire confirmera ensuite.`
          ),
          components: [
            new ActionRowBuilder().addComponents(
              button(`pick:usd:${parsed.value}`, dollarLabel.slice(0, 80), ButtonStyle.Primary, "💵").setDisabled(!prices || dollarSat < 1),
              button(`pick:ltc:${parsed.value}`, ltcLabel.slice(0, 80), ButtonStyle.Secondary, "🪙").setDisabled(!asLtc)
            ),
          ],
        });
      }

      await interaction.deferUpdate(); // the price lookup can take a moment
      const outcome = await withLock(deal.channelId, () => setDealAmount(deal, value, arg));
      if (outcome.error) return interaction.followUp({ content: `❌ ${outcome.error}`, flags: ephemeral });
      return;
    }

    if (isPaypal(deal) && kind === "staffpp") {
      if (!staffFor(deal, interaction.member) || isParticipant(deal, user.id)) return reply(interaction, T("❌ Staff only.", "❌ Réservé au staff."));
      if (deal.state !== "choose_pp") return reply(interaction, T("❌ This is not possible in the current state of the deal.", "❌ Impossible dans l'état actuel du deal."));
      if (!EMAIL.test(value)) return reply(interaction, T("❌ That is not a valid PayPal email address.", "❌ Ce n'est pas une adresse email PayPal valide."));
      deal.ppId = "";
      deal.ppEmail = value;
      deal.ppLabel = interaction.member?.displayName || user.username || "Staff";
      deal.ppHolder = user.id;
      deal.state = "awaiting_payment";
      saveStore();
      await reply(interaction, T("✅ Your PayPal is set. The payer sees it now.", "✅ Ton PayPal est enregistré. Le payeur le voit maintenant."));
      await foldStepCard(deal, T(`✅  **PayPal**  ·  given by ${mention(user.id)}`, `✅  **PayPal**  ·  donné par ${mention(user.id)}`));
      await postPaymentCard(deal);
      return logLine(`💙 Deal #${deal.n}: PayPal given by <@${user.id}> (<#${deal.channelId}>).`);
    }

    if (isPaypal(deal) && kind === "payout") {
      if (user.id !== deal.receiverId) return reply(interaction, T("❌ Not allowed.", "❌ Non autorisé."));
      if (deal.state !== "released" || deal.frozen) return reply(interaction, T("❌ This is not possible in the current state of the deal.", "❌ Impossible dans l'état actuel du deal."));
      if (!EMAIL.test(value)) return reply(interaction, T("❌ That is not a valid PayPal email address.", "❌ Ce n'est pas une adresse email PayPal valide."));
      deal.payoutPaypal = value;
      deal.state = "payout_pending";
      saveStore();
      await reply(interaction, T("✅ Sent to staff. They pay you and mark the deal as done.", "✅ Envoyé au staff. Il te paie puis marque le deal comme terminé."));
      await advance(deal, { summary: T("🏦  **PayPal email received**", "🏦  **Email PayPal reçu**"), ping: [staffPing(deal), deal.senderId] });
      return logLine(`🏦 Deal #${deal.n}: pay ${fmtFiat(deal.amountCents, deal.currency)} to ${value} (<#${deal.channelId}>).`);
    }

    if (isPaypal(deal) && kind === "payout_sent") {
      if (!staffFor(deal, interaction.member)) return reply(interaction, T("❌ Staff only.", "❌ Réservé au staff."));
      if (deal.state !== "payout_pending") return reply(interaction, T("❌ This is not possible in the current state of the deal.", "❌ Impossible dans l'état actuel du deal."));
      deal.resultNote = value;
      deal.state = "done";
      recordStat(deal, "done");
      saveStore();
      await reply(interaction, T("✅ Deal marked as done.", "✅ Deal marqué comme terminé."));
      await advance(deal, { summary: T(`🏦  **Payout sent by staff**  ·  ${mention(user.id)}`, `🏦  **Versement envoyé par le staff**  ·  ${mention(user.id)}`), ping: [deal.receiverId, deal.senderId] });
      return logLine(`✅ Deal #${deal.n}: PayPal payout sent by <@${user.id}>.`);
    }

    if (isPaypal(deal) && kind === "refund_pp") {
      if (!staffFor(deal, interaction.member)) return reply(interaction, T("❌ Staff only.", "❌ Réservé au staff."));
      if (!["funded", "released", "payout_pending"].includes(deal.state)) return reply(interaction, T("❌ Nothing to refund.", "❌ Rien à rembourser."));
      deal.resultNote = value;
      deal.state = "refunded";
      recordStat(deal, "refunded");
      saveStore();
      await reply(interaction, T("✅ Deal marked as refunded.", "✅ Deal marqué comme remboursé."));
      await refreshPaymentCard(deal);
      await advance(deal, { summary: T(`↩️  **Refunded by staff**  ·  ${mention(user.id)}`, `↩️  **Remboursé par le staff**  ·  ${mention(user.id)}`), ping: [deal.senderId] });
      return logLine(`↩️ Deal #${deal.n}: PayPal payment refunded by <@${user.id}>.`);
    }

    // payout / refund: both send the whole balance of the deal address
    const isRefund = kind === "refund";
    if (isRefund ? !staffFor(deal, interaction.member) : user.id !== deal.receiverId) return reply(interaction, T("❌ Not allowed.", "❌ Non autorisé."));
    if (!isValidLtcAddress(value)) return reply(interaction, T("❌ That is not a valid Litecoin address.", "❌ Ce n'est pas une adresse Litecoin valide."));
    if (value === deal.address) return reply(interaction, T("❌ You cannot send the funds back to the deposit address.", "❌ Tu ne peux pas renvoyer les fonds vers l'adresse de dépôt."));

    await interaction.deferReply({ flags: ephemeral });

    const result = await withLock(deal.channelId, async () => {
      const allowed = isRefund ? ["confirming", "funded", "released"] : ["released"];
      if (!allowed.includes(deal.state) || (!isRefund && deal.frozen)) {
        return { error: T("This is not possible in the current state of the deal.", "Impossible dans l'état actuel du deal.") };
      }
      const previous = deal.state;
      deal.state = "paying"; // saved first so a restart never pays twice
      saveStore();
      try {
        const sent = await sweep(deal, value);
        if (isRefund) {
          deal.state = "refunded";
          deal.refundAddress = value;
          deal.refundTxid = sent.txid;
        } else {
          deal.state = "done";
          deal.payoutAddress = value;
          deal.payoutTxid = sent.txid;
        }
        deal.feeSat = sent.fee;
        deal.sentSat = sent.outValue;
        recordStat(deal, isRefund ? "refunded" : "done");
        saveStore();
        return { sent };
      } catch (error) {
        deal.state = previous;
        saveStore();
        return { error: errText(deal, error?.message || String(error)) };
      }
    });

    if (result.error) {
      console.error(`⚠️ Middleman: ${isRefund ? "refund" : "payout"} failed for deal #${deal.n}:`, result.error);
      return interaction.editReply(T(`❌ Could not send the funds: ${result.error}\nNothing was lost, you can try again.`, `❌ Impossible d'envoyer les fonds : ${result.error}\nRien n'est perdu, tu peux réessayer.`));
    }

    const { sent } = result;
    await interaction.editReply(T("✅ Funds sent.", "✅ Fonds envoyés."));
    await refreshPaymentCard(deal);
    await advance(deal, {
      summary: isRefund
        ? T(`↩️  **Refunded by staff**  ·  ${satToLtc(sent.outValue)} LTC`, `↩️  **Remboursé par le staff**  ·  ${satToLtc(sent.outValue)} LTC`)
        : T(`🏦  **Payout address received**  ·  ${satToLtc(sent.outValue)} LTC sent`, `🏦  **Adresse de versement reçue**  ·  ${satToLtc(sent.outValue)} LTC envoyés`),
      ping: isRefund ? [deal.senderId] : [deal.receiverId, deal.senderId],
    });
    return logLine(`${isRefund ? "↩️ Refund" : "✅ Payout"} deal #${deal.n}: ${satToLtc(sent.outValue)} LTC, tx ${sent.txid}`);
  }

  /* Returns true when the interaction belongs to the middleman, so index.js stops there. */
  async function handleInteraction(interaction) {
    const id = interaction.customId;
    const isPayPalCommand = Boolean(interaction.isChatInputCommand?.()) && interaction.commandName === "paypal";
    if (isPayPalCommand || (typeof id === "string" && id.startsWith("pp:"))) {
      try {
        if (!enabled) await reply(interaction, "❌ The middleman is not configured yet (MM_SEED is missing).");
        else await handlePaypalAdmin(interaction);
      } catch (error) {
        console.error("⚠️ PayPal accounts error:", error?.message || error);
        const message = "❌ Something went wrong. Check the bot console.";
        if (interaction.deferred || interaction.replied) await interaction.followUp({ content: message, flags: ephemeral }).catch(() => {});
        else await interaction.reply({ content: message, flags: ephemeral }).catch(() => {});
      }
      return true;
    }
    const isAccessCommand = Boolean(interaction.isChatInputCommand?.()) && interaction.commandName === "access";
    if (isAccessCommand || (typeof id === "string" && id.startsWith("ac:"))) {
      try {
        if (!enabled) await reply(interaction, "❌ The middleman is not configured yet (MM_SEED is missing).");
        else await handleAccessAdmin(interaction);
      } catch (error) {
        console.error("⚠️ Access error:", error?.message || error);
        const message = "❌ Something went wrong. Check the bot console.";
        if (interaction.deferred || interaction.replied) await interaction.followUp({ content: message, flags: ephemeral }).catch(() => {});
        else await interaction.reply({ content: message, flags: ephemeral }).catch(() => {});
      }
      return true;
    }
    const isTiersCommand = Boolean(interaction.isChatInputCommand?.()) && interaction.commandName === "tiers";
    if (isTiersCommand || (typeof id === "string" && id.startsWith("tr:"))) {
      try {
        if (!enabled) await reply(interaction, "❌ The middleman is not configured yet (MM_SEED is missing).");
        else await handleTiersAdmin(interaction);
      } catch (error) {
        console.error("⚠️ Amount ranges error:", error?.message || error);
        const message = "❌ Something went wrong. Check the bot console.";
        if (interaction.deferred || interaction.replied) await interaction.followUp({ content: message, flags: ephemeral }).catch(() => {});
        else await interaction.reply({ content: message, flags: ephemeral }).catch(() => {});
      }
      return true;
    }
    if (typeof id !== "string" || !id.startsWith("mm:")) return false;

    // the language of the ticket also tells how to answer when the deal itself is gone
    const L = { lang: /:fr$/.test(interaction.channel?.topic || "") ? "fr" : "en" };
    try {
      if (!enabled) {
        await reply(interaction, tr(L, "❌ The middleman is not configured yet (MM_SEED is missing).", "❌ Le middleman n'est pas encore configuré (MM_SEED manque)."));
        return true;
      }

      const deal = store.deals[interaction.channelId];
      if (!deal) {
        await reply(interaction, tr(L, "❌ This deal no longer exists.", "❌ Ce deal n'existe plus."));
        return true;
      }
      L.lang = deal.lang === "fr" ? "fr" : "en";

      const parts = id.split(":"); // mm:action[:arg]  |  mm:m:kind
      if (interaction.isModalSubmit()) await handleModal(interaction, deal, parts[2], parts[3]);
      else if (interaction.isUserSelectMenu?.() && parts[1] === "pickpartner") await handlePartnerPick(interaction, deal);
      else if (interaction.isButton()) await handleButton(interaction, deal, parts[1], parts[2], parts[3]);
    } catch (error) {
      console.error("⚠️ Middleman error:", error?.message || error);
      const message = tr(L, "❌ Something went wrong. Check the bot console.", "❌ Une erreur est survenue. Regarde la console du bot.");
      if (interaction.deferred || interaction.replied) await interaction.followUp({ content: message, flags: ephemeral }).catch(() => {});
      else await interaction.reply({ content: message, flags: ephemeral }).catch(() => {});
    }
    return true;
  }

  function init(discordClient, opts = {}) {
    client = discordClient;
    options = { ...options, ...opts };
    if (!cfg.seed) {
      console.log("ℹ️ Middleman disabled (set MM_SEED to enable it).");
      return;
    }
    try {
      initWallet();
      loadStore();
    } catch (error) {
      console.error("❌ Middleman disabled:", error.message);
      return;
    }

    // A restart in the middle of a payout leaves the deal in "paying": staff must check it on the explorer.
    for (const deal of Object.values(store.deals)) {
      if (deal.state === "paying") {
        deal.frozen = true;
        deal.state = "released";
        saveStore();
        console.error(`⚠️ Middleman: deal #${deal.n} was interrupted while sending. Check ${deal.address} on the explorer before retrying.`);
      }
    }

    // MM_PAYPAL_EMAIL in the .env becomes the first account, once; after that /paypal is the only place to manage them
    if (!Array.isArray(store.paypal)) store.paypal = [];
    if (!store.paypal.length && EMAIL.test(cfg.paypalEmail)) {
      store.paypal.push({ id: `a${store.nextPaypal || 1}`, label: "Main", email: cfg.paypalEmail, holderId: "", away: false });
      store.nextPaypal = (store.nextPaypal || 1) + 1;
      saveStore();
    }

    ensureTiers();

    enabled = true;
    timer = setInterval(() => watcherTick().catch((e) => console.error("Middleman watcher error:", e?.message || e)), cfg.pollMs);
    console.log(`💱 Middleman enabled (${cfg.confirmations} confirmation(s), polling every ${cfg.pollMs / 1000}s).`);
  }

  /* node vxmp-mm.js new-seed          -> prints a fresh seed
     node vxmp-mm.js new-seed --save   -> writes it straight into .env (nothing to copy)  */
  function newSeed(save, force) {
    const existing = cfg.seed;
    const mnemonic = bip39.generateMnemonic();
    cfg.seed = mnemonic;
    initWallet();

    if (!save) {
      console.log("\nMM_SEED=" + mnemonic);
      console.log("First deposit address:", addressOf(0));
      console.log("\nPut the MM_SEED line in your .env, and back the words up OFFLINE. Anyone with them controls the funds.\n");
      return;
    }

    if (bip39.validateMnemonic(existing) && !force) {
      console.log("\n⚠️ A valid MM_SEED is already in your .env, so I did not touch it (its funds would be lost).");
      console.log("Back it up, then run: node vxmp-mm.js new-seed --save --force\n");
      return;
    }

    const file = path.join(process.cwd(), ".env");
    let text = "";
    try {
      text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    } catch {
      // no .env yet: it will be created
    }
    const out = [];
    let skipping = false;
    for (const line of text.split(/\r?\n/)) {
      if (/^\s*MM_SEED\s*=/.test(line)) { skipping = true; continue; }
      if (skipping && line.trim() && !/^\s*#/.test(line) && !/^\s*[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line)) continue;
      skipping = false;
      out.push(line);
    }
    while (out.length && !out[out.length - 1].trim()) out.pop();
    out.push("MM_SEED=" + mnemonic);
    fs.writeFileSync(file, out.join("\n") + "\n");

    console.log("\n✅ New seed saved in .env (not shown here).");
    console.log("First deposit address:", addressOf(0));
    console.log('Back it up: run "notepad .env", write the 12 words on paper, close it. Anyone with them controls the funds.\n');
  }

  /* Is this member staff for the ticket of that channel? (general staff, or the role of its amount range) */
  const isStaffFor = (channelId, member) => (store.deals[channelId] ? staffFor(store.deals[channelId], member) : isStaff(member));

  return { init, openDeal, blocksClose, forget, handleInteraction, newSeed, paypalStatus, tierOptions, tierRole: tierRoleId, isStaffFor, accessRoles: ltcAccess, panelStats, panelInfo };
})();

/* =====================================================
   IMAGES: smooth picture cards drawn by the bot itself (no library to install).
   Text uses the Outfit font (c) 2021 The Outfit Project Authors, SIL Open Font License 1.1,
   embedded below as a small subset (Latin letters, digits and common signs).
===================================================== */

const gfx = (() => {
  const zlib = require("zlib");

  /* ---------- PNG writer ---------- */
  const CRC = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };

  /* ---------- PNG reader (for avatars): 8/16 bit, grey / RGB / palette / alpha, not interlaced ---------- */
  function decodePng(buf) {
    try {
      buf = Buffer.from(buf);
      if (buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) return null;
      let pos = 8;
      let ihdr = null;
      let plte = null;
      let trns = null;
      const idat = [];
      while (pos + 8 <= buf.length) {
        const len = buf.readUInt32BE(pos);
        const type = buf.toString("ascii", pos + 4, pos + 8);
        const data = buf.subarray(pos + 8, pos + 8 + len);
        if (type === "IHDR") ihdr = { w: data.readUInt32BE(0), h: data.readUInt32BE(4), depth: data[8], color: data[9], interlace: data[12] };
        else if (type === "PLTE") plte = data;
        else if (type === "tRNS") trns = data;
        else if (type === "IDAT") idat.push(data);
        else if (type === "IEND") break;
        pos += 12 + len;
      }
      if (!ihdr || ihdr.interlace || !idat.length || ihdr.w * ihdr.h > 4096 * 4096) return null;
      const { w, h, depth, color } = ihdr;
      const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color];
      if (!channels || ![1, 2, 4, 8, 16].includes(depth)) return null;
      const bitsPerPixel = channels * depth;
      const bpp = Math.max(1, bitsPerPixel >> 3);
      const stride = Math.ceil((w * bitsPerPixel) / 8);
      const raw = zlib.inflateSync(Buffer.concat(idat));
      const img = Buffer.alloc(stride * h);
      for (let y = 0; y < h; y++) {
        const f = raw[y * (stride + 1)];
        const src = y * (stride + 1) + 1;
        const dst = y * stride;
        for (let x = 0; x < stride; x++) {
          const a = x >= bpp ? img[dst + x - bpp] : 0;
          const b = y > 0 ? img[dst - stride + x] : 0;
          const c = x >= bpp && y > 0 ? img[dst - stride + x - bpp] : 0;
          let v = raw[src + x];
          if (f === 1) v += a;
          else if (f === 2) v += b;
          else if (f === 3) v += (a + b) >> 1;
          else if (f === 4) {
            const pa = Math.abs(b - c);
            const pb = Math.abs(a - c);
            const pc = Math.abs(a + b - 2 * c);
            v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          }
          img[dst + x] = v & 255;
        }
      }
      const out = new Uint8Array(w * h * 4);
      const sample = (row, index) => {
        // value `index` (in samples) of a row, scaled to 0..255 for depths below 8
        if (depth === 8) return img[row + index];
        if (depth === 16) return img[row + index * 2];
        const perByte = 8 / depth;
        const byte = img[row + Math.floor(index / perByte)];
        const shift = 8 - depth * ((index % perByte) + 1);
        return (byte >> shift) & ((1 << depth) - 1);
      };
      for (let y = 0; y < h; y++) {
        const row = y * stride;
        for (let x = 0; x < w; x++) {
          const o = (y * w + x) * 4;
          let r, g, b, a = 255;
          if (color === 3) {
            const i = sample(row, x);
            r = plte[i * 3]; g = plte[i * 3 + 1]; b = plte[i * 3 + 2];
            if (trns && i < trns.length) a = trns[i];
          } else if (color === 0) {
            const v = sample(row, x);
            r = g = b = depth < 8 ? Math.round((v * 255) / ((1 << depth) - 1)) : v;
          } else if (color === 4) {
            r = g = b = sample(row, x * 2);
            a = sample(row, x * 2 + 1);
          } else {
            r = sample(row, x * channels); g = sample(row, x * channels + 1); b = sample(row, x * channels + 2);
            if (color === 6) a = sample(row, x * channels + 3);
          }
          out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = a;
        }
      }
      return { w, h, data: out };
    } catch {
      return null;
    }
  }

  /* ---------- colours ---------- */
  const hex = (h) => {
    if (Array.isArray(h)) return h;
    let s = String(h).replace("#", "");
    if (s.length === 3) s = s.split("").map((c) => c + c).join("");
    return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)];
  };
  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const smooth = (a, b, v) => {
    const t = clamp01((v - a) / (b - a));
    return t * t * (3 - 2 * t);
  };
  const mixc = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  /* A paint is a colour or a function (x, y) -> [r, g, b]. */
  const lin = (x0, y0, x1, y1, stops) => {
    const s = stops.map(([t, c]) => [t, hex(c)]);
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len2 = dx * dx + dy * dy || 1;
    return (x, y) => {
      const t = clamp01(((x - x0) * dx + (y - y0) * dy) / len2);
      for (let i = 1; i < s.length; i++) if (t <= s[i][0]) return mixc(s[i - 1][1], s[i][1], (t - s[i - 1][0]) / (s[i][0] - s[i - 1][0] || 1));
      return s[s.length - 1][1];
    };
  };
  const radial = (cx, cy, r, stops) => {
    const s = stops.map(([t, c]) => [t, hex(c)]);
    return (x, y) => {
      const t = clamp01(Math.hypot(x - cx, y - cy) / r);
      for (let i = 1; i < s.length; i++) if (t <= s[i][0]) return mixc(s[i - 1][1], s[i][1], (t - s[i - 1][0]) / (s[i][0] - s[i - 1][0] || 1));
      return s[s.length - 1][1];
    };
  };
  const rngOf = (seed) => {
    let h = 1779033703 ^ String(seed).length;
    for (const ch of String(seed)) {
      h = Math.imul(h ^ ch.charCodeAt(0), 3432918353);
      h = (h << 13) | (h >>> 19);
    }
    let a = h >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };

  /* ---------- fonts: a small TrueType reader and an exact-coverage rasteriser ---------- */
  const B64 = {
    bold: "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",
    regular: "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",
  };
  function loadFont(b64) {
    const buf = Buffer.from(b64, "base64");
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const tables = {};
    for (let i = 0; i < dv.getUint16(4); i++) {
      const o = 12 + i * 16;
      tables[buf.toString("ascii", o, o + 4)] = dv.getUint32(o + 8);
    }
    const upem = dv.getUint16(tables.head + 18);
    const locFormat = dv.getInt16(tables.head + 50);
    const numGlyphs = dv.getUint16(tables.maxp + 4);
    const numHM = dv.getUint16(tables.hhea + 34);
    const advance = (g) => dv.getUint16(tables.hmtx + Math.min(g, numHM - 1) * 4);
    const loca = (g) => (locFormat ? dv.getUint32(tables.loca + g * 4) : dv.getUint16(tables.loca + g * 2) * 2);
    // cmap, format 4 (Unicode BMP)
    let cmap = 0;
    for (let i = 0; i < dv.getUint16(tables.cmap + 2); i++) {
      const rec = tables.cmap + 4 + i * 8;
      const off = tables.cmap + dv.getUint32(rec + 4);
      if (dv.getUint16(off) === 4 && !cmap) cmap = off;
    }
    const segX2 = dv.getUint16(cmap + 6);
    const endP = cmap + 14;
    const startP = endP + segX2 + 2;
    const deltaP = startP + segX2;
    const rangeP = deltaP + segX2;
    const gidOf = (code) => {
      for (let i = 0; i < segX2; i += 2) {
        if (dv.getUint16(endP + i) < code) continue;
        const start = dv.getUint16(startP + i);
        if (start > code) return 0;
        const delta = dv.getInt16(deltaP + i);
        const range = dv.getUint16(rangeP + i);
        if (!range) return (code + delta) & 0xffff;
        const g = dv.getUint16(rangeP + i + range + 2 * (code - start));
        return g ? (g + delta) & 0xffff : 0;
      }
      return 0;
    };
    const cache = new Map();
    /* The outline of a glyph: a list of contours, each a list of { x, y, on } in font units. */
    function outline(gid, depth = 0) {
      if (cache.has(gid) && depth === 0) return cache.get(gid);
      const start = loca(gid);
      const end = loca(gid + 1);
      let contours = [];
      if (end > start && depth < 6) {
        let p = tables.glyf + start;
        const n = dv.getInt16(p);
        p += 10;
        if (n >= 0) {
          const ends = [];
          for (let i = 0; i < n; i++) ends.push(dv.getUint16(p + i * 2));
          p += n * 2;
          p += 2 + dv.getUint16(p);
          const count = n ? ends[n - 1] + 1 : 0;
          const flags = [];
          while (flags.length < count) {
            const f = dv.getUint8(p++);
            flags.push(f);
            if (f & 8) for (let r = dv.getUint8(p++); r > 0; r--) flags.push(f);
          }
          const xs = [];
          let v = 0;
          for (const f of flags) {
            if (f & 2) { const d = dv.getUint8(p++); v += f & 16 ? d : -d; } else if (!(f & 16)) { v += dv.getInt16(p); p += 2; }
            xs.push(v);
          }
          const ys = [];
          v = 0;
          for (const f of flags) {
            if (f & 4) { const d = dv.getUint8(p++); v += f & 32 ? d : -d; } else if (!(f & 32)) { v += dv.getInt16(p); p += 2; }
            ys.push(v);
          }
          let a = 0;
          for (const e of ends) {
            const pts = [];
            for (let i = a; i <= e; i++) pts.push({ x: xs[i], y: ys[i], on: Boolean(flags[i] & 1) });
            contours.push(pts);
            a = e + 1;
          }
        } else {
          for (;;) {
            const flags = dv.getUint16(p);
            const sub = dv.getUint16(p + 2);
            p += 4;
            let dx = 0;
            let dy = 0;
            if (flags & 1) { dx = flags & 2 ? dv.getInt16(p) : dv.getUint16(p); dy = flags & 2 ? dv.getInt16(p + 2) : dv.getUint16(p + 2); p += 4; } else { dx = flags & 2 ? dv.getInt8(p) : dv.getUint8(p); dy = flags & 2 ? dv.getInt8(p + 1) : dv.getUint8(p + 1); p += 2; }
            let a = 1, b = 0, c = 0, d = 1;
            const f2 = (o) => dv.getInt16(o) / 16384;
            if (flags & 8) { a = d = f2(p); p += 2; } else if (flags & 0x40) { a = f2(p); d = f2(p + 2); p += 4; } else if (flags & 0x80) { a = f2(p); b = f2(p + 2); c = f2(p + 4); d = f2(p + 6); p += 8; }
            for (const contour of outline(sub, depth + 1)) contours.push(contour.map((pt) => ({ x: pt.x * a + pt.y * c + dx, y: pt.x * b + pt.y * d + dy, on: pt.on })));
            if (!(flags & 0x20)) break;
          }
        }
      }
      if (depth === 0) cache.set(gid, contours);
      return contours;
    }
    return { upem, gidOf, advance, outline, numGlyphs };
  }
  let FONTS = null;
  const fonts = () => FONTS || (FONTS = { bold: loadFont(B64.bold), regular: loadFont(B64.regular) });

  /* A contour as a polygon in pixels (quadratic curves flattened). */
  function flatten(contour, scale, ox, oy) {
    const n = contour.length;
    if (n < 2) return [];
    const full = [];
    for (let i = 0; i < n; i++) {
      const cur = contour[i];
      const nxt = contour[(i + 1) % n];
      full.push(cur);
      if (!cur.on && !nxt.on) full.push({ x: (cur.x + nxt.x) / 2, y: (cur.y + nxt.y) / 2, on: true });
    }
    const first = full.findIndex((p) => p.on);
    if (first < 0) return [];
    const pts = [...full.slice(first), ...full.slice(0, first)];
    const m = pts.length;
    const tx = (p) => [ox + p.x * scale, oy - p.y * scale];
    const out = [tx(pts[0])];
    let i = 0;
    while (i < m) {
      const b = pts[(i + 1) % m];
      if (b.on) {
        out.push(tx(b));
        i += 1;
      } else {
        const a = tx(pts[i]);
        const q = tx(b);
        const c = tx(pts[(i + 2) % m]);
        for (let k = 1; k <= 8; k++) {
          const t = k / 8;
          const u = 1 - t;
          out.push([u * u * a[0] + 2 * u * t * q[0] + t * t * c[0], u * u * a[1] + 2 * u * t * q[1] + t * t * c[1]]);
        }
        i += 2;
      }
    }
    return out;
  }

  /* Exact area coverage of polygons (non-zero fill) in a w x h grid. */
  function coverage(polys, w, h) {
    const a = new Float32Array(w * h + w + 4);
    const line = (p0, p1) => {
      if (p0[1] === p1[1]) return;
      let dir = 1;
      let [x0, y0] = p0;
      let [x1, y1] = p1;
      if (y0 > y1) { dir = -1; [x0, y0, x1, y1] = [x1, y1, x0, y0]; }
      const dxdy = (x1 - x0) / (y1 - y0);
      let x = x0;
      if (y0 < 0) x -= y0 * dxdy;
      const yStart = Math.max(0, Math.floor(y0));
      const yEnd = Math.min(h, Math.ceil(y1));
      for (let y = yStart; y < yEnd; y++) {
        const base = y * w;
        const dy = Math.min(y + 1, y1) - Math.max(y, y0);
        const xnext = x + dxdy * dy;
        const d = dy * dir;
        let xa = x < xnext ? x : xnext;
        let xb = x < xnext ? xnext : x;
        xa = Math.max(0, Math.min(w, xa));
        xb = Math.max(0, Math.min(w, xb));
        const xaf = Math.floor(xa);
        const xai = xaf;
        const xbc = Math.ceil(xb);
        if (xbc <= xai + 1) {
          const xmf = 0.5 * (xa + xb) - xaf;
          a[base + xai] += d - d * xmf;
          a[base + xai + 1] += d * xmf;
        } else {
          const s = 1 / (xb - xa);
          const x0f = xa - xaf;
          const a0 = 0.5 * s * (1 - x0f) * (1 - x0f);
          const x1f = xb - xbc + 1;
          const am = 0.5 * s * x1f * x1f;
          a[base + xai] += d * a0;
          if (xbc === xai + 2) a[base + xai + 1] += d * (1 - a0 - am);
          else {
            const a1 = s * (1.5 - x0f);
            a[base + xai + 1] += d * (a1 - a0);
            for (let xi = xai + 2; xi < xbc - 1; xi++) a[base + xi] += d * s;
            const a2 = a1 + (xbc - xai - 3) * s;
            a[base + xbc - 1] += d * (1 - a2 - am);
          }
          a[base + xbc] += d * am;
        }
        x = xnext;
      }
    };
    for (const poly of polys) {
      for (let i = 0; i < poly.length; i++) line(poly[i], poly[(i + 1) % poly.length]);
    }
    const cov = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      let acc = 0;
      for (let x = 0; x < w; x++) {
        acc += a[y * w + x];
        const v = Math.abs(acc);
        cov[y * w + x] = v > 1 ? 1 : v;
      }
    }
    return cov;
  }

  /* The text as a coverage mask. Origin: pen at (pad, baseline). */
  function textMask(font, str, size, spacing, pad) {
    const scale = size / font.upem;
    const items = [];
    let pen = 0;
    for (const ch of String(str)) {
      const code = ch.codePointAt(0);
      let gid = font.gidOf(code);
      if (!gid && ch !== " " && ch !== " ") continue; // not in the font: skipped
      if (ch === " ") gid = font.gidOf(32);
      items.push({ gid, x: pen });
      pen += font.advance(gid) * scale + spacing;
    }
    const width = Math.max(0, pen - spacing);
    const asc = Math.ceil(size * 1.05) + pad;
    const desc = Math.ceil(size * 0.4) + pad;
    const w = Math.ceil(width) + pad * 2 + 2;
    const h = asc + desc;
    const mask = new Float32Array(w * h);
    for (const it of items) {
      const polys = font.outline(it.gid).map((c) => flatten(c, scale, pad + it.x, asc)).filter((p) => p.length > 2);
      if (!polys.length) continue;
      let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
      for (const poly of polys) for (const [x, y] of poly) { if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y; }
      const bx = Math.max(0, Math.floor(minx) - 1);
      const by = Math.max(0, Math.floor(miny) - 1);
      const bw = Math.min(w, Math.ceil(maxx) + 1) - bx;
      const bh = Math.min(h, Math.ceil(maxy) + 1) - by;
      if (bw <= 0 || bh <= 0) continue;
      const cov = coverage(polys.map((poly) => poly.map(([x, y]) => [x - bx, y - by])), bw, bh);
      for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
        const v = cov[y * bw + x];
        if (v > 0) { const i = (by + y) * w + bx + x; mask[i] = Math.min(1, mask[i] + v); }
      }
    }
    return { mask, w, h, width, baseline: asc, pad, scale };
  }

  /* Three box blurs make a soft, gaussian-like blur of a mask. */
  function blurMask(src, w, h, radius) {
    let a = Float32Array.from(src);
    let b = new Float32Array(src.length);
    const r = Math.max(1, Math.round(radius / 2));
    for (let pass = 0; pass < 3; pass++) {
      for (let y = 0; y < h; y++) {
        let sum = 0;
        for (let x = -r; x <= r; x++) sum += a[y * w + Math.max(0, Math.min(w - 1, x))];
        for (let x = 0; x < w; x++) {
          b[y * w + x] = sum / (2 * r + 1);
          sum += a[y * w + Math.min(w - 1, x + r + 1)] - a[y * w + Math.max(0, x - r)];
        }
      }
      for (let x = 0; x < w; x++) {
        let sum = 0;
        for (let y = -r; y <= r; y++) sum += b[Math.max(0, Math.min(h - 1, y)) * w + x];
        for (let y = 0; y < h; y++) {
          a[y * w + x] = sum / (2 * r + 1);
          sum += b[Math.min(h - 1, y + r + 1) * w + x] - b[Math.max(0, y - r) * w + x];
        }
      }
    }
    return a;
  }

  const CAP = 0.7; // cap height of the font, in em

  /* ---------- the canvas ---------- */
  class Canvas {
    constructor(w, h, bg1 = "#101226", bg2 = null) {
      this.w = w;
      this.h = h;
      this.px = new Float32Array(w * h * 3);
      const paint = bg2 ? lin(0, 0, 0, h, [[0, bg1], [1, bg2]]) : null;
      const c = hex(bg1);
      for (let y = 0; y < h; y++) {
        const col = paint ? paint(0, y) : c;
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 3;
          this.px[i] = col[0]; this.px[i + 1] = col[1]; this.px[i + 2] = col[2];
        }
      }
    }
    clone() {
      const c = Object.create(Canvas.prototype);
      c.w = this.w;
      c.h = this.h;
      c.px = Float32Array.from(this.px);
      return c;
    }
    blend(x, y, c, a) {
      if (a <= 0 || x < 0 || y < 0 || x >= this.w || y >= this.h) return;
      const i = (y * this.w + x) * 3;
      const p = this.px;
      p[i] += (c[0] - p[i]) * a;
      p[i + 1] += (c[1] - p[i + 1]) * a;
      p[i + 2] += (c[2] - p[i + 2]) * a;
    }
    /* Fills where sdf(x, y) <= 0 with a soft edge. */
    shape(sdf, x0, y0, x1, y1, paint, alpha = 1) {
      const fixed = typeof paint === "function" ? null : hex(paint);
      for (let y = Math.max(0, Math.floor(y0)); y < Math.min(this.h, Math.ceil(y1)); y++) {
        for (let x = Math.max(0, Math.floor(x0)); x < Math.min(this.w, Math.ceil(x1)); x++) {
          const cover = clamp01(0.5 - sdf(x + 0.5, y + 0.5));
          if (cover > 0) this.blend(x, y, fixed || paint(x + 0.5, y + 0.5), cover * alpha);
        }
      }
    }
    /* A soft glow or shadow around a shape: 1 inside, fading to 0 over `blur` pixels outside. */
    soft(sdf, x0, y0, x1, y1, blur, color, alpha = 1) {
      const col = hex(color);
      for (let y = Math.max(0, Math.floor(y0 - blur)); y < Math.min(this.h, Math.ceil(y1 + blur)); y++) {
        for (let x = Math.max(0, Math.floor(x0 - blur)); x < Math.min(this.w, Math.ceil(x1 + blur)); x++) {
          const d = sdf(x + 0.5, y + 0.5);
          const v = d <= 0 ? 1 : 1 - smooth(0, blur, d);
          if (v > 0) this.blend(x, y, col, v * v * alpha);
        }
      }
    }
    round(x, y, w, h, r, paint, alpha = 1) {
      r = Math.min(r, w / 2, h / 2);
      this.shape(roundSdf(x, y, w, h, r), x - 1, y - 1, x + w + 1, y + h + 1, paint, alpha);
    }
    roundShadow(x, y, w, h, r, blur, color, alpha, dy = 0) {
      r = Math.min(r, w / 2, h / 2);
      this.soft(roundSdf(x, y + dy, w, h, r), x, y + dy, x + w, y + h + dy, blur, color, alpha);
    }
    circle(cx, cy, r, paint, alpha = 1) {
      this.shape((px, py) => Math.hypot(px - cx, py - cy) - r, cx - r - 1, cy - r - 1, cx + r + 1, cy + r + 1, paint, alpha);
    }
    ring(cx, cy, r, thickness, paint, alpha = 1) {
      this.shape((px, py) => Math.abs(Math.hypot(px - cx, py - cy) - r) - thickness / 2, cx - r - thickness, cy - r - thickness, cx + r + thickness, cy + r + thickness, paint, alpha);
    }
    ellipse(cx, cy, rx, ry, paint, alpha = 1) {
      this.shape((px, py) => (Math.hypot((px - cx) / rx, (py - cy) / ry) - 1) * Math.min(rx, ry), cx - rx - 1, cy - ry - 1, cx + rx + 1, cy + ry + 1, paint, alpha);
    }
    /* A soft blob (shadow or highlight): full in the middle, fading smoothly to nothing. */
    ellipseSoft(cx, cy, rx, ry, blur, color, alpha) {
      const col = hex(color);
      const rx2 = rx + blur;
      const ry2 = ry + blur;
      const from = Math.min(0.9, Math.max(rx, ry) > 0 ? Math.min(rx / rx2, ry / ry2) * 0.5 : 0);
      for (let y = Math.max(0, Math.floor(cy - ry2)); y < Math.min(this.h, Math.ceil(cy + ry2)); y++) {
        for (let x = Math.max(0, Math.floor(cx - rx2)); x < Math.min(this.w, Math.ceil(cx + rx2)); x++) {
          const t = Math.hypot((x + 0.5 - cx) / rx2, (y + 0.5 - cy) / ry2);
          const v = 1 - smooth(from, 1, t);
          if (v > 0) this.blend(x, y, col, v * v * alpha);
        }
      }
    }
    glow(cx, cy, r, color, alpha = 0.5) {
      const col = hex(color);
      for (let y = Math.max(0, Math.floor(cy - r)); y < Math.min(this.h, Math.ceil(cy + r)); y++) {
        for (let x = Math.max(0, Math.floor(cx - r)); x < Math.min(this.w, Math.ceil(cx + r)); x++) {
          const t = 1 - Math.hypot(x + 0.5 - cx, y + 0.5 - cy) / r;
          if (t > 0) this.blend(x, y, col, t * t * (3 - 2 * t) * alpha);
        }
      }
    }
    segment(x0, y0, x1, y1, width, paint, alpha = 1) {
      const dx = x1 - x0;
      const dy = y1 - y0;
      const len2 = dx * dx + dy * dy || 1;
      this.shape((px, py) => {
        const t = clamp01(((px - x0) * dx + (py - y0) * dy) / len2);
        return Math.hypot(px - (x0 + dx * t), py - (y0 + dy * t)) - width / 2;
      }, Math.min(x0, x1) - width, Math.min(y0, y1) - width, Math.max(x0, x1) + width, Math.max(y0, y1) + width, paint, alpha);
    }
    /* Polygons (lists of [x, y]) filled with a paint. */
    polygons(polys, paint, alpha = 1) {
      let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
      for (const poly of polys) for (const [x, y] of poly) { if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y; }
      const bx = Math.max(0, Math.floor(minx) - 1);
      const by = Math.max(0, Math.floor(miny) - 1);
      const bw = Math.min(this.w, Math.ceil(maxx) + 1) - bx;
      const bh = Math.min(this.h, Math.ceil(maxy) + 1) - by;
      if (bw <= 0 || bh <= 0) return;
      const cov = coverage(polys.map((poly) => poly.map(([x, y]) => [x - bx, y - by])), bw, bh);
      const fixed = typeof paint === "function" ? null : hex(paint);
      for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
        const v = cov[y * bw + x];
        if (v > 0) this.blend(bx + x, by + y, fixed || paint(bx + x + 0.5, by + y + 0.5), v * alpha);
      }
    }
    /* A four-pointed sparkle. */
    sparkle(cx, cy, r, color, alpha = 0.8) {
      this.glow(cx, cy, r * 2.4, color, alpha * 0.35);
      const pts = [];
      for (let k = 0; k < 8; k++) {
        const ang = (Math.PI / 4) * k - Math.PI / 2;
        const rr = k % 2 === 0 ? r : r * 0.22;
        pts.push([cx + Math.cos(ang) * rr, cy + Math.sin(ang) * rr]);
      }
      this.polygons([pts], color, alpha);
    }
    /* A rotated rectangle (confetti). */
    confetti(cx, cy, w, h, angle, color, alpha = 1) {
      const c = Math.cos(angle);
      const s = Math.sin(angle);
      const pts = [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]].map(([x, y]) => [cx + x * c - y * s, cy + x * s + y * c]);
      this.polygons([pts], color, alpha);
    }
    /* A picture (decoded avatar) as a circle. */
    avatar(img, cx, cy, d) {
      const r = d / 2;
      for (let y = Math.max(0, Math.floor(cy - r) - 1); y < Math.min(this.h, Math.ceil(cy + r) + 1); y++) {
        for (let x = Math.max(0, Math.floor(cx - r) - 1); x < Math.min(this.w, Math.ceil(cx + r) + 1); x++) {
          const cover = clamp01(0.5 - (Math.hypot(x + 0.5 - cx, y + 0.5 - cy) - r));
          if (cover <= 0) continue;
          const u = ((x + 0.5 - (cx - r)) / d) * img.w - 0.5;
          const v = ((y + 0.5 - (cy - r)) / d) * img.h - 0.5;
          const x0 = Math.max(0, Math.min(img.w - 1, Math.floor(u)));
          const y0 = Math.max(0, Math.min(img.h - 1, Math.floor(v)));
          const x1 = Math.min(img.w - 1, x0 + 1);
          const y1 = Math.min(img.h - 1, y0 + 1);
          const fx = clamp01(u - x0);
          const fy = clamp01(v - y0);
          const at = (px, py, k) => img.data[(py * img.w + px) * 4 + k];
          const ch = (k) => (at(x0, y0, k) * (1 - fx) + at(x1, y0, k) * fx) * (1 - fy) + (at(x0, y1, k) * (1 - fx) + at(x1, y1, k) * fx) * fy;
          this.blend(x, y, [ch(0), ch(1), ch(2)], cover * (ch(3) / 255));
        }
      }
    }
    /* A picture with transparency (a logo), centred at (cx, cy) and fitted in a square of `size` pixels. */
    image(img, cx, cy, size, alpha = 1) {
      const x0 = cx - size / 2;
      const y0 = cy - size / 2;
      for (let y = Math.max(0, Math.floor(y0)); y < Math.min(this.h, Math.ceil(y0 + size)); y++) {
        for (let x = Math.max(0, Math.floor(x0)); x < Math.min(this.w, Math.ceil(x0 + size)); x++) {
          const u = ((x + 0.5 - x0) / size) * img.w - 0.5;
          const v = ((y + 0.5 - y0) / size) * img.h - 0.5;
          const ix = Math.max(0, Math.min(img.w - 1, Math.floor(u)));
          const iy = Math.max(0, Math.min(img.h - 1, Math.floor(v)));
          const jx = Math.min(img.w - 1, ix + 1);
          const jy = Math.min(img.h - 1, iy + 1);
          const fx = clamp01(u - ix);
          const fy = clamp01(v - iy);
          let r = 0, g = 0, b = 0, a = 0;
          for (const [px, py, wgt] of [[ix, iy, (1 - fx) * (1 - fy)], [jx, iy, fx * (1 - fy)], [ix, jy, (1 - fx) * fy], [jx, jy, fx * fy]]) {
            const o = (py * img.w + px) * 4;
            const pa = (img.data[o + 3] / 255) * wgt; // averaged with their transparency, so edges have no dark fringe
            r += img.data[o] * pa; g += img.data[o + 1] * pa; b += img.data[o + 2] * pa; a += pa;
          }
          if (a > 0.002) this.blend(x, y, [r / a, g / a, b / a], a * alpha);
        }
      }
    }
    measure(str, size, font = "bold", spacing = 0) {
      return textMask(fonts()[font === "regular" ? "regular" : "bold"], str, size, spacing, 0).width;
    }
    /* Text. y is the vertical middle of the capital letters (valign "middle"), their top ("top") or the baseline. Returns the width. */
    text(str, x, y, size, o = {}) {
      const font = fonts()[o.font === "regular" ? "regular" : "bold"];
      const blurPad = Math.ceil(Math.max(o.glow?.blur || 0, (o.shadow?.blur || 0) + Math.max(Math.abs(o.shadow?.dx || 0), Math.abs(o.shadow?.dy || 0)))) + 3;
      const m = textMask(font, str, size, o.spacing || 0, blurPad);
      const left = o.align === "center" ? x - m.width / 2 : o.align === "right" ? x - m.width : x;
      const base = o.valign === "baseline" ? y : o.valign === "top" ? y + CAP * size : y + (CAP * size) / 2;
      const ox = Math.round(left - m.pad);
      const oy = Math.round(base - m.baseline);
      const stamp = (mask, color, alpha, dx = 0, dy = 0) => {
        const col = hex(color);
        for (let j = 0; j < m.h; j++) for (let i = 0; i < m.w; i++) {
          const v = mask[j * m.w + i];
          if (v > 0.002) this.blend(ox + i + dx, oy + j + dy, col, v * alpha);
        }
      };
      if (o.glow) stamp(blurMask(m.mask, m.w, m.h, o.glow.blur), o.glow.color || "#ffffff", o.glow.alpha ?? 0.7);
      if (o.shadow) stamp(blurMask(m.mask, m.w, m.h, o.shadow.blur ?? 4), o.shadow.color || "#000000", o.shadow.alpha ?? 0.5, Math.round(o.shadow.dx || 0), Math.round(o.shadow.dy ?? 3));
      const top = base - CAP * size;
      const paint = o.paint ? o.paint(top, base) : o.gradient ? lin(0, top, 0, base, o.gradient) : null;
      const fixed = paint ? null : hex(o.color || THEME.text || "#ffffff");
      const opacity = o.alpha ?? 1;
      for (let j = 0; j < m.h; j++) for (let i = 0; i < m.w; i++) {
        const v = m.mask[j * m.w + i];
        if (v > 0.002) this.blend(ox + i, oy + j, fixed || paint(ox + i, oy + j), v * opacity);
      }
      return m.width;
    }
    /* A rounded glass panel with a soft shadow and a bright edge. */
    glass(x, y, w, h, r, alpha = 0.1) {
      this.roundShadow(x, y, w, h, r, 26, "#000000", 0.3, 10);
      this.round(x, y, w, h, r, "#ffffff", alpha);
      this.shape((px, py) => Math.abs(roundSdf(x, y, w, h, r)(px, py) + 1) - 0.9, x - 2, y - 2, x + w + 2, y + h + 2, lin(x, y, x + w, y + h, [[0, "#ffffff"], [1, "#9aa4ff"]]), 0.28);
    }
    /* A pill with a paint and a text in the middle. */
    pill(x, y, w, h, paint, str, size, o = {}) {
      this.roundShadow(x, y, w, h, h / 2, 12, o.glow || "#000000", o.glow ? 0.45 : 0.25, 3);
      this.round(x, y, w, h, h / 2, paint);
      this.round(x, y, w, h / 2, h / 2, "#ffffff", 0.14);
      if (str) this.text(str, x + w / 2, y + h / 2, size, { align: "center", spacing: o.spacing || 0, color: o.color || "#ffffff", shadow: { dx: 0, dy: 1, blur: 2, alpha: 0.35 } });
    }
    /* A progress bar with a glow. */
    bar(x, y, w, h, fraction, stops = ACC([[0, "#2effa8"], [1, "#19c7ff"]])) {
      this.round(x, y, w, h, h / 2, "#000000", 0.38);
      const fw = Math.max(h, w * clamp01(fraction));
      if (fraction > 0) {
        this.roundShadow(x, y, fw, h, h / 2, 14, stops[stops.length - 1][1], 0.45, 0);
        this.round(x, y, fw, h, h / 2, lin(x, 0, x + w, 0, stops));
        this.round(x + 2, y + 2, Math.max(0, fw - 4), h / 2 - 1, (h - 4) / 4, "#ffffff", 0.28);
      }
    }
    png() {
      const raw = Buffer.alloc((this.w * 4 + 1) * this.h);
      let seed = 12345;
      for (let y = 0; y < this.h; y++) {
        const row = y * (this.w * 4 + 1);
        raw[row] = 0;
        for (let x = 0; x < this.w; x++) {
          const i = (y * this.w + x) * 3;
          const o = row + 1 + x * 4;
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          const noise = (seed / 4294967296 - 0.5) * 1.2; // a little dither keeps gradients smooth
          raw[o] = Math.max(0, Math.min(255, Math.round(this.px[i] + noise)));
          raw[o + 1] = Math.max(0, Math.min(255, Math.round(this.px[i + 1] + noise)));
          raw[o + 2] = Math.max(0, Math.min(255, Math.round(this.px[i + 2] + noise)));
          raw[o + 3] = 255;
        }
      }
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(this.w, 0);
      ihdr.writeUInt32BE(this.h, 4);
      ihdr[8] = 8;
      ihdr[9] = 6;
      return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw, { level: 6 })), chunk("IEND", Buffer.alloc(0))]);
    }
  }
  function roundSdf(x, y, w, h, r) {
    return (px, py) => {
      const dx = Math.abs(px - (x + w / 2)) - (w / 2 - r);
      const dy = Math.abs(py - (y + h / 2)) - (h / 2 - r);
      return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
    };
  }

  /* ---------- animated GIF ---------- */
  /* 255 colours that fit the given RGB samples best (median cut). */
  function medianCut(samples, count) {
    const total = samples.length / 3;
    const boxes = [Array.from({ length: total }, (_, i) => i)];
    const range = (box) => {
      const lo = [255, 255, 255];
      const hi = [0, 0, 0];
      for (const i of box) for (let k = 0; k < 3; k++) { const v = samples[i * 3 + k]; if (v < lo[k]) lo[k] = v; if (v > hi[k]) hi[k] = v; }
      const spans = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
      const channel = spans.indexOf(Math.max(...spans));
      return { channel, span: spans[channel] };
    };
    const info = boxes.map(range);
    while (boxes.length < count) {
      let pick = -1;
      let best = 0;
      for (let b = 0; b < boxes.length; b++) {
        const score = boxes[b].length > 1 ? info[b].span * Math.sqrt(boxes[b].length) : 0;
        if (score > best) { best = score; pick = b; }
      }
      if (pick < 0) break;
      const box = boxes[pick];
      const ch = info[pick].channel;
      box.sort((a, b) => samples[a * 3 + ch] - samples[b * 3 + ch]);
      const mid = box.length >> 1;
      const left = box.slice(0, mid);
      const right = box.slice(mid);
      boxes[pick] = left;
      info[pick] = range(left);
      boxes.push(right);
      info.push(range(right));
    }
    return boxes.map((box) => {
      let r = 0, g = 0, b = 0;
      for (const i of box) { r += samples[i * 3]; g += samples[i * 3 + 1]; b += samples[i * 3 + 2]; }
      const n = box.length || 1;
      return [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
    });
  }

  /* GIF's own compression (LZW), the encoder of the classic gif.js. Returns the data sub-blocks. */
  function lzw(indices, minCode) {
    const clear = 1 << minCode;
    const eof = clear + 1;
    const bytes = [];
    let acc = 0;
    let bits = 0;
    let nbits = minCode + 1;
    let maxcode = (1 << nbits) - 1;
    let free = clear + 2;
    let clearFlag = false;
    const write = (code) => {
      acc |= code << bits;
      bits += nbits;
      while (bits >= 8) { bytes.push(acc & 255); acc >>>= 8; bits -= 8; }
    };
    const output = (code) => {
      write(code);
      if (free > maxcode || clearFlag) {
        if (clearFlag) { nbits = minCode + 1; maxcode = (1 << nbits) - 1; clearFlag = false; } else { nbits++; maxcode = nbits === 12 ? 4096 : (1 << nbits) - 1; }
      }
    };
    const dict = new Map();
    output(clear);
    let cur = indices[0];
    for (let i = 1; i < indices.length; i++) {
      const k = indices[i];
      const key = cur * 256 + k;
      const found = dict.get(key);
      if (found !== undefined) { cur = found; continue; }
      output(cur);
      cur = k;
      if (free < 4096) dict.set(key, free++);
      else { dict.clear(); free = clear + 2; clearFlag = true; output(clear); }
    }
    output(cur);
    output(eof);
    if (bits > 0) bytes.push(acc & 255);
    const out = [];
    for (let i = 0; i < bytes.length; i += 255) {
      const part = bytes.slice(i, i + 255);
      out.push(part.length, ...part);
    }
    out.push(0);
    return Buffer.from(out);
  }

  const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
  /* Canvases -> one animated GIF (loops forever). Pixels that do not change from a frame to the next are left transparent. */
  function encodeGif(canvases, delayCs = 5) {
    const w = canvases[0].w;
    const h = canvases[0].h;
    // palette from a handful of frames
    const sample = [];
    const picks = [0, 0.25, 0.5, 0.75, 1].map((k) => Math.min(canvases.length - 1, Math.round(k * (canvases.length - 1)))).filter((v, i, a) => a.indexOf(v) === i);
    const stride = Math.max(1, Math.ceil((w * h * picks.length) / 30000)); // about 30 000 samples: enough for a good palette, quick to sort
    for (const f of picks) for (let i = 0; i < w * h; i += stride) sample.push(canvases[f].px[i * 3], canvases[f].px[i * 3 + 1], canvases[f].px[i * 3 + 2]);
    const palette = medianCut(Uint8Array.from(sample.map((v) => Math.max(0, Math.min(255, Math.round(v))))), 255);
    while (palette.length < 255) palette.push([0, 0, 0]);
    const TRANSPARENT = 255;
    const lut = new Int16Array(32768).fill(-1);
    const nearest = (r, g, b) => {
      const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      if (lut[key] >= 0) return lut[key];
      const rr = (r & 0xf8) + 4, gg = (g & 0xf8) + 4, bb = (b & 0xf8) + 4;
      let best = 0;
      let bd = Infinity;
      for (let i = 0; i < 255; i++) {
        const d = (palette[i][0] - rr) ** 2 + (palette[i][1] - gg) ** 2 + (palette[i][2] - bb) ** 2;
        if (d < bd) { bd = d; best = i; }
      }
      lut[key] = best;
      return best;
    };
    const quantize = (c) => {
      const idx = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 3;
        const dv = (BAYER[(y & 3) * 4 + (x & 3)] - 7.5) * 1.6;
        idx[y * w + x] = nearest(Math.max(0, Math.min(255, Math.round(c.px[i] + dv))), Math.max(0, Math.min(255, Math.round(c.px[i + 1] + dv))), Math.max(0, Math.min(255, Math.round(c.px[i + 2] + dv))));
      }
      return idx;
    };
    const head = Buffer.alloc(13);
    head.write("GIF89a", 0, "ascii");
    head.writeUInt16LE(w, 6);
    head.writeUInt16LE(h, 8);
    head[10] = 0xf7; // global colour table, 256 entries
    const table = Buffer.alloc(768);
    palette.forEach((c, i) => { table[i * 3] = c[0]; table[i * 3 + 1] = c[1]; table[i * 3 + 2] = c[2]; });
    const parts = [head, table, Buffer.from([0x21, 0xff, 0x0b, ...Buffer.from("NETSCAPE2.0", "ascii"), 3, 1, 0, 0, 0])];
    let prev = null;
    for (const canvas of canvases) {
      const idx = quantize(canvas);
      let x0 = 0, y0 = 0, x1 = w, y1 = h;
      let data = idx;
      let transparent = 0;
      if (prev) {
        let minx = w, miny = h, maxx = -1, maxy = -1;
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (idx[y * w + x] !== prev[y * w + x]) { if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y; }
        if (maxx < 0) { minx = 0; miny = 0; maxx = 0; maxy = 0; }
        x0 = minx; y0 = miny; x1 = maxx + 1; y1 = maxy + 1;
        data = new Uint8Array((x1 - x0) * (y1 - y0));
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) data[(y - y0) * (x1 - x0) + (x - x0)] = idx[y * w + x] === prev[y * w + x] ? TRANSPARENT : idx[y * w + x];
        transparent = 1;
      }
      const gce = Buffer.from([0x21, 0xf9, 0x04, (1 << 2) | transparent, delayCs & 255, delayCs >> 8, TRANSPARENT, 0]);
      const desc = Buffer.alloc(10);
      desc[0] = 0x2c;
      desc.writeUInt16LE(x0, 1);
      desc.writeUInt16LE(y0, 3);
      desc.writeUInt16LE(x1 - x0, 5);
      desc.writeUInt16LE(y1 - y0, 7);
      parts.push(gce, desc, Buffer.from([8]), lzw(data, 8));
      prev = idx;
    }
    parts.push(Buffer.from([0x3b]));
    return Buffer.concat(parts);
  }

  /* ---------- logos of the payment methods (small PNGs with transparency) ---------- */
  const LOGO_B64 = {
    ltc: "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",
    paypal: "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",
  };
  const logoCache = new Map();
  const logo = (kind) => {
    if (!Object.prototype.hasOwnProperty.call(LOGO_B64, kind)) return null;
    if (!logoCache.has(kind)) logoCache.set(kind, decodePng(Buffer.from(LOGO_B64[kind], "base64")));
    return logoCache.get(kind);
  };

  /* ---------- shared look ---------- */
  const PALETTES = [
    ["#170f3d", "#3a1c78", "#7c4dff", "#ff4fd8", "#3ad1ff"], // purple
    ["#06204a", "#0b4a8f", "#19c7ff", "#6a5bff", "#00e0b0"], // ocean
    ["#2a0f3d", "#7a1f5c", "#ff6a3d", "#ffc94d", "#ff3d81"], // sunset
    ["#062b2b", "#0b5d4b", "#2effa8", "#2bb5ff", "#a6ff4d"], // emerald
    ["#1d1038", "#5a1f7a", "#ff5ccf", "#7a6bff", "#ffd34d"], // candy
  ];
  const pickPalette = (seed) => PALETTES[Math.floor(rngOf(seed + "pal")() * PALETTES.length)];
  const GOLD = [[0, "#fff3b0"], [0.5, "#ffc93c"], [1, "#ff8a1f"]];
  /* the server's colour theme (/theme): every card takes these colours instead of the purple, pink and gold */
  let THEME = {};
  const setTheme = (th) => {
    const ok = (v) => (/^#[0-9a-f]{6}$/i.test(v || "") ? v.toLowerCase() : "");
    THEME = { a: ok(th?.color), b: ok(th?.color2) || ok(th?.color), title: ok(th?.titleColor), text: ok(th?.textColor), confetti: th?.confetti !== false, sparkles: th?.sparkles !== false };
  };
  const shade = (c, k) => "#" + hex(c).map((v) => Math.max(0, Math.min(255, Math.round(k < 0 ? v * (1 + k) : v + (255 - v) * k))).toString(16).padStart(2, "0")).join("");
  const ACC = (stops) => (THEME.a ? [[0, THEME.a], [1, THEME.b]] : stops);
  const ACC1 = (c) => THEME.a || c;
  const GLD = () => (THEME.title ? [[0, shade(THEME.title, 0.55)], [1, THEME.title]] : THEME.a ? [[0, "#ffffff"], [1, shade(THEME.a, 0.5)]] : GOLD);
  const GLW = (c) => THEME.title || THEME.a || c;
  const TTL = (stops) => (THEME.title || THEME.a ? GLD() : stops);
  const CONF = (arr) => (THEME.a ? [THEME.a, THEME.b, "#ffffff", shade(THEME.a, 0.45), THEME.b, THEME.a] : arr);
  const CONFN = (n) => (THEME.confetti === false ? 0 : n);
  const PAL = (pal) => (THEME.a ? [shade(THEME.a, -0.82), shade(THEME.b, -0.62), THEME.a, THEME.a, THEME.b] : pal);

  /* A colourful background: a gradient, soft glows, sparkles. */
  /* the server's own background pictures (by kind of card); "all" is used for every kind without its own */
  const BACKDROPS = {};
  const setBackdrop = (kind, img) => {
    if (img) BACKDROPS[kind] = img;
    else delete BACKDROPS[kind];
  };
  /* a card's ground: the server's picture (a bit darker so the text stays readable), or the colour gradient */
  function ground(c, kind, gradient) {
    const img = BACKDROPS[kind] || BACKDROPS.all;
    if (!img) return gradient();
    const cover = coverCanvas(img, c.w, c.h);
    for (let i = 0; i < c.px.length; i++) c.px[i] = cover.px[i] * 0.6;
  }
  function aurora(c, seed, pal, sparkles = 14) {
    if (THEME.sparkles === false) sparkles = 0;
    const r = rngOf(seed);
    const paint = lin(0, 0, c.w * 0.4, c.h, [[0, pal[0]], [1, pal[1]]]);
    for (let y = 0; y < c.h; y++) for (let x = 0; x < c.w; x++) {
      const col = paint(x, y);
      const i = (y * c.w + x) * 3;
      c.px[i] = col[0]; c.px[i + 1] = col[1]; c.px[i + 2] = col[2];
    }
    c.glow(c.w * (0.1 + r() * 0.3), c.h * (0.1 + r() * 0.6), c.w * 0.6, pal[2], 0.55);
    c.glow(c.w * (0.6 + r() * 0.35), c.h * (0.2 + r() * 0.7), c.w * 0.55, pal[3], 0.5);
    c.glow(c.w * (0.3 + r() * 0.4), c.h * (0.7 + r() * 0.4), c.w * 0.45, pal[4], 0.3);
    for (let k = 0; k < 7; k++) c.ring(r() * c.w, r() * c.h, 20 + r() * 70, 2, "#ffffff", 0.05 + r() * 0.05);
    for (let k = 0; k < sparkles; k++) c.sparkle(r() * c.w, r() * c.h, 3 + r() * 7, "#ffffff", 0.2 + r() * 0.5);
  }
  const fitSize = (c, str, maxWidth, maxSize, font = "bold", spacing = 0) => {
    let s = maxSize;
    while (s > 10 && c.measure(str, s, font, spacing) > maxWidth) s -= 2;
    return s;
  };
  const cutText = (c, str, maxWidth, size, font = "bold") => {
    let s = String(str ?? "");
    if (c.measure(s, size, font) <= maxWidth) return s;
    while (s.length > 1 && c.measure(`${s}…`, size, font) > maxWidth) s = s.slice(0, -1);
    return `${s}…`;
  };
  const initial = (name) => (String(name || "?").normalize("NFD").replace(/[^\p{L}\p{N}]/gu, "")[0] || "?").toUpperCase();

  /* The avatar of a member in a circle with a coloured ring (or a coloured disc with an initial). */
  function portrait(c, cx, cy, d, name, img, ringStops, glowColor) {
    c.glow(cx, cy, d * 0.95, glowColor, 0.55);
    c.circle(cx + 2, cy + 6, d / 2 + 4, "#000000", 0.35);
    c.ring(cx, cy, d / 2 + 5, 8, lin(cx - d / 2, cy - d / 2, cx + d / 2, cy + d / 2, ringStops));
    if (img) {
      c.avatar(img, cx, cy, d);
    } else {
      c.circle(cx, cy, d / 2, lin(cx - d / 2, cy - d / 2, cx + d / 2, cy + d / 2, ACC([[0, "#7c8cff"], [1, "#d96bff"]])));
      c.text(initial(name), cx, cy, d * 0.5, { align: "center", shadow: { dy: 3, blur: 5, alpha: 0.4 } });
    }
  }

  /* ---------- cards ---------- */
  function rank({ name, level, into, need, rank: place, xp, label, avatar }) {
    const c = new Canvas(860, 280);
    const pal = PAL(pickPalette(name));
    ground(c, "rank", () => aurora(c, name, pal));
    c.glass(24, 24, 812, 232, 34);
    portrait(c, 126, 140, 148, name, avatar, [[0, pal[3]], [1, pal[4]]], pal[2]);
    c.text(cutText(c, name, 410, 46), 224, 70, 46, { shadow: { dy: 3, blur: 6, alpha: 0.5 } });
    c.pill(224, 102, 158, 40, lin(224, 0, 382, 0, ACC([[0, "#7c4dff"], [1, "#ff4fd8"]])), `${label.rank} #${place}`, 22, { spacing: 2, glow: ACC1("#7c4dff") });
    c.text(`${xp} XP`, 398, 122, 24, { font: "regular", color: "#ffffff", alpha: 0.8 });
    c.text(label.level, 812, 56, 22, { align: "right", spacing: 6, font: "regular", color: "#ffffff", alpha: 0.75 });
    c.text(String(level), 812, 112, fitSize(c, String(level), 150, 92), { align: "right", gradient: GLD(), glow: { blur: 14, color: GLW("#ffb02e"), alpha: 0.5 }, shadow: { dy: 4, blur: 6, alpha: 0.45 } });
    c.bar(224, 168, 588, 34, into / need);
    c.text(`${xp} / ${xp - into + need} XP`, 224, 228, 22, { font: "regular", alpha: 0.9 });
    c.text(`${Math.round((into / need) * 100)}%`, 812, 228, 22, { align: "right", font: "regular", alpha: 0.9 });
    return c.png();
  }

  /* The card of an XP step (every 100 XP by default): the colours change as the XP grows. */
  function xpStep({ name, xp, total = xp, gained, level, into, need, rank: place, next, avatar, label }) {
    const c = new Canvas(860, 300);
    const pal = PAL(PALETTES[Math.floor(xp / 500) % PALETTES.length]);
    ground(c, "xp", () => aurora(c, `${name}${xp}`, pal, 18));
    const r = rngOf(`${name}${xp}stars`);
    const colors = CONF([pal[2], pal[3], pal[4], "#ffffff", "#ffd34d"]);
    for (let k = 0; k < CONFN(34); k++) c.confetti(r() * 860, r() * 300, 7 + r() * 9, 3 + r() * 4, r() * Math.PI, colors[Math.floor(r() * colors.length)], 0.45 + r() * 0.4);
    c.glass(22, 22, 816, 256, 34, 0.12);
    portrait(c, 132, 150, 160, name, avatar, [[0, pal[3]], [1, pal[4]]], pal[2]);
    c.pill(236, 44, 214, 38, lin(236, 0, 450, 0, [[0, pal[2]], [1, pal[3]]]), label.step, 19, { spacing: 3, glow: pal[2] });
    const big = `${xp} XP`;
    c.text(big, 236, 130, fitSize(c, big, 380, 78), { gradient: GLD(), glow: { blur: 18, color: GLW("#ffb02e"), alpha: 0.6 }, shadow: { dy: 4, blur: 8, alpha: 0.55 } });
    if (gained) c.text(`+${gained} XP`, 812, 66, 26, { align: "right", color: "#7cffb0", glow: { blur: 10, color: "#2effa8", alpha: 0.6 } });
    c.text(cutText(c, name, 300, 30), 812, 118, 30, { align: "right", shadow: { dy: 2, blur: 5, alpha: 0.5 } });
    c.text(`${label.level} ${level}${place ? `  ·  ${label.rank} #${place}` : ""}`, 236, 178, 22, { font: "regular", alpha: 0.9, spacing: 2 });
    c.bar(236, 194, 576, 26, into / need);
    c.text(`${total} / ${total - into + need} XP  ·  ${label.level} ${level + 1}`, 236, 248, 20, { font: "regular", alpha: 0.85 });
    c.text(`${label.next} ${next} XP`, 812, 248, 20, { align: "right", font: "regular", alpha: 0.85 });
    return c.png();
  }

  function leaderboard(rows, label) {
    const rowH = 90;
    const h = 150 + rows.length * rowH + 24;
    const c = new Canvas(900, h);
    ground(c, "leaderboard", () => aurora(c, "leaderboard", PAL(PALETTES[0]), 20));
    c.text(label.title, 450, 64, fitSize(c, label.title, 700, 66), { align: "center", spacing: 4, gradient: TTL([[0, "#ffffff"], [1, "#ffd9a0"]]), glow: { blur: 16, color: GLW("#ffb02e"), alpha: 0.5 }, shadow: { dy: 4, blur: 8, alpha: 0.5 } });
    c.round(380, 104, 140, 4, lin(380, 0, 520, 0, ACC([[0, "#7c4dff"], [1, "#ff4fd8"]])));
    const medal = [[[0, "#fff3b0"], [1, "#e69b1a"]], [[0, "#f4f6fb"], [1, "#9aa5bd"]], [[0, "#ffd0a0"], [1, "#b8651b"]]];
    rows.forEach((r, n) => {
      const y = 130 + n * rowH;
      c.glass(30, y, 840, rowH - 14, 38, n === 0 ? 0.15 : 0.09);
      if (n < 3) c.round(30, y, 840, rowH - 14, 38, medal[n][1][1], 0.12);
      const cy = y + (rowH - 14) / 2;
      c.circle(82, cy, 27, lin(55, cy - 27, 109, cy + 27, n < 3 ? medal[n] : [[0, "#6b7390"], [1, "#464c68"]]));
      c.text(String(n + 1), 82, cy, 28, { align: "center", color: n < 3 ? "#3a2a05" : "#ffffff" });
      if (r.avatar) {
        c.ring(158, cy, 30, 4, lin(128, cy - 30, 188, cy + 30, n < 3 ? medal[n] : ACC([[0, "#7c8cff"], [1, "#d96bff"]])));
        c.avatar(r.avatar, 158, cy, 52);
      } else {
        c.circle(158, cy, 28, lin(130, cy - 28, 186, cy + 28, ACC([[0, "#7c8cff"], [1, "#d96bff"]])));
        c.text(initial(r.name), 158, cy, 28, { align: "center" });
      }
      c.text(cutText(c, r.name, 330, 30), 206, cy - 12, 30, { shadow: { dy: 2, blur: 4, alpha: 0.4 } });
      c.bar(206, cy + 12, 330, 12, r.into / r.need);
      c.text(label.level, 836, cy - 18, 18, { align: "right", spacing: 4, font: "regular", alpha: 0.75 });
      c.text(String(r.level), 836, cy + 11, fitSize(c, String(r.level), 110, 42), { align: "right", gradient: GLD(), glow: { blur: 8, color: GLW("#ffb02e"), alpha: 0.4 } });
      c.text(r.sub ?? `${r.xp} XP`, 700, cy + 4, 22, { align: "right", font: "regular", alpha: 0.85 });
    });
    return c.png();
  }

  function levelUp({ name, level, from, label, avatar }) {
    const c = new Canvas(760, 300);
    const pal = PAL(["#2b1604", "#7a3a0c", "#ffd34d", "#ff8a3d", "#fff0a0"]);
    ground(c, "levelup", () => aurora(c, `${name}${level}`, pal, 10));
    const r = rngOf(`${name}${level}confetti`);
    const colors = CONF(["#ffd34d", "#ff5ccf", "#5cd5ff", "#7cffb0", "#ffffff", "#ff8a3d"]);
    for (let k = 0; k < CONFN(46); k++) c.confetti(r() * 760, r() * 300, 8 + r() * 10, 4 + r() * 5, r() * Math.PI, colors[Math.floor(r() * colors.length)], 0.55 + r() * 0.4);
    c.glass(20, 20, 720, 260, 34, 0.1);
    portrait(c, 140, 150, 156, name, avatar, GLD(), GLW("#ffb02e"));
    c.text(label.up, 236, 78, fitSize(c, label.up, 480, 66), { gradient: GLD(), glow: { blur: 16, color: GLW("#ffb02e"), alpha: 0.6 }, shadow: { dy: 4, blur: 8, alpha: 0.55 } });
    c.text(cutText(c, name, 470, 34), 236, 140, 34, { shadow: { dy: 2, blur: 5, alpha: 0.5 } });
    if (typeof from === "number") {
      c.text(String(from), 236, 214, 52, { font: "regular", alpha: 0.55 });
      const fx = 236 + c.measure(String(from), 52, "regular") + 16;
      c.text("→", fx, 214, 44, { color: GLW("#ffd34d") });
      c.text(`${label.level} ${level}`, fx + 56, 214, 66, { gradient: GLD(), glow: { blur: 12, color: GLW("#ffb02e"), alpha: 0.55 }, shadow: { dy: 4, blur: 6, alpha: 0.5 } });
    } else c.text(`${label.level} ${level}`, 236, 214, 66, { gradient: GLD(), glow: { blur: 12, color: GLW("#ffb02e"), alpha: 0.55 } });
    return c.png();
  }

  function coin(face, letter, caption) {
    const c = new Canvas(320, 340);
    ground(c, "fun", () => aurora(c, "coin", PALETTES[0], 10));
    c.ellipseSoft(160, 288, 96, 14, 14, "#000000", 0.5);
    c.glow(160, 150, 160, "#ffb02e", 0.35);
    c.circle(160, 150, 122, lin(60, 40, 260, 260, [[0, "#fff3b0"], [0.45, "#f0b429"], [1, "#9a5d08"]]));
    c.circle(160, 150, 106, lin(60, 40, 260, 260, [[0, "#c47a0c"], [1, "#fff0a0"]]));
    c.circle(160, 150, 100, radial(130, 110, 150, [[0, "#ffe680"], [0.6, "#f0b429"], [1, "#c8860e"]]));
    c.ring(160, 150, 82, 3, "#a86a0a", 0.5);
    c.text(letter, 160, 150, 128, { align: "center", color: "#ffeaa0", shadow: { dx: -2, dy: -2, blur: 1, color: "#fff7cc", alpha: 0.7 } });
    c.text(letter, 160, 150, 128, { align: "center", gradient: [[0, "#b8730a"], [1, "#7a4505"]], shadow: { dx: 2, dy: 3, blur: 2, color: "#5a3200", alpha: 0.5 } });
    c.ellipseSoft(112, 92, 52, 20, 18, "#ffffff", 0.35);
    c.sparkle(262, 66, 11, "#ffffff", 0.9);
    c.sparkle(54, 214, 8, "#ffe9a0", 0.9);
    c.sparkle(274, 226, 6, "#ffffff", 0.7);
    if (caption) c.pill(110, 296, 100, 34, lin(110, 0, 210, 0, ACC([[0, "#7c4dff"], [1, "#ff4fd8"]])), caption, 20, { spacing: 3, glow: ACC1("#7c4dff") });
    return c.png();
  }

  function dice(faces, value) {
    const c = new Canvas(320, 340);
    ground(c, "fun", () => aurora(c, `dice${value}`, PALETTES[1], 10));
    c.ellipseSoft(160, 290, 98, 14, 14, "#000000", 0.5);
    c.roundShadow(52, 48, 216, 216, 48, 24, "#000000", 0.35, 14);
    c.round(52, 48, 216, 216, 48, lin(52, 48, 268, 264, [[0, "#ffffff"], [1, "#cfd6ee"]]));
    c.round(58, 54, 204, 204, 42, lin(58, 54, 262, 258, [[0, "#f6f8ff"], [1, "#e6eaf8"]]));
    c.round(66, 58, 188, 60, 30, "#ffffff", 0.55);
    const pips = { 1: [[0, 0]], 2: [[-1, -1], [1, 1]], 3: [[-1, -1], [0, 0], [1, 1]], 4: [[-1, -1], [1, -1], [-1, 1], [1, 1]], 5: [[-1, -1], [1, -1], [0, 0], [-1, 1], [1, 1]], 6: [[-1, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [1, 1]] };
    if (faces <= 6) {
      for (const [dx, dy] of pips[value]) {
        const x = 160 + dx * 56;
        const y = 156 + dy * 56;
        c.circle(x + 1, y + 3, 20, "#000000", 0.18);
        c.circle(x, y, 20, radial(x - 6, y - 7, 30, [[0, "#4a4f8f"], [1, "#12132e"]]));
        c.circle(x - 6, y - 7, 5, "#ffffff", 0.45);
      }
    } else {
      c.text(String(value), 160, 156, fitSize(c, String(value), 150, 118), { align: "center", gradient: [[0, "#4a4f8f"], [1, "#12132e"]], shadow: { dy: 3, blur: 3, alpha: 0.25 } });
    }
    c.pill(116, 298, 88, 34, lin(116, 0, 204, 0, ACC([[0, "#19c7ff"], [1, "#7c4dff"]])), `d${faces}`, 22, { spacing: 2, glow: ACC1("#19c7ff") });
    return c.png();
  }

  function eightBall() {
    const c = new Canvas(320, 320);
    ground(c, "fun", () => aurora(c, "8ball", PALETTES[0], 12));
    c.ellipseSoft(160, 286, 96, 13, 14, "#000000", 0.5);
    c.glow(160, 150, 170, "#7c4dff", 0.45);
    c.circle(160, 148, 124, radial(120, 96, 200, [[0, "#5b5f99"], [0.35, "#15172e"], [1, "#04040c"]]));
    c.circle(160, 128, 58, lin(110, 70, 210, 190, [[0, "#ffffff"], [1, "#c9cee8"]]));
    c.text("8", 160, 128, 92, { align: "center", gradient: [[0, "#2a2d5e"], [1, "#0b0b1f"]], shadow: { dy: 2, blur: 2, alpha: 0.2 } });
    c.ellipseSoft(106, 78, 46, 22, 20, "#ffffff", 0.45);
    c.sparkle(262, 52, 10, "#ffffff", 0.9);
    c.sparkle(52, 236, 7, "#c9b6ff", 0.9);
    return c.png();
  }

  function quizCard(lines, label, opts = {}) {
    const c = new Canvas(720, 320);
    ground(c, "quiz", () => aurora(c, lines.join("|"), PAL(PALETTES[0]), 16));
    c.glass(20, 20, 680, 280, 36, 0.09);
    c.pill(44, 40, 118, 42, lin(44, 0, 162, 0, ACC([[0, "#7c4dff"], [1, "#ff4fd8"]])), label, 24, { spacing: 4, glow: ACC1("#7c4dff") });
    c.pill(584, 40, 92, 42, lin(584, 0, 676, 0, ACC([[0, "#19c7ff"], [1, "#7c4dff"]])), opts.timer || "30 s", 22, { spacing: 1, glow: ACC1("#19c7ff") });
    const spacing = opts.spacing || 0;
    const size = Math.min(...lines.map((l) => fitSize(c, l, 600, 104, "bold", spacing)));
    const total = lines.length * CAP * size + (lines.length - 1) * 30;
    let y = 190 - total / 2 + (CAP * size) / 2 + 14;
    for (const l of lines) {
      c.text(l, 360, y, size, { align: "center", spacing, gradient: [[0, "#ffffff"], [1, "#d9d2ff"]], glow: { blur: 14, color: "#9b7bff", alpha: 0.6 }, shadow: { dy: 4, blur: 8, alpha: 0.5 } });
      y += CAP * size + 30;
    }
    c.round(300, 276, 120, 4, lin(300, 0, 420, 0, ACC([[0, "#7c4dff"], [1, "#ff4fd8"]])));
    return c.png();
  }

  /* The shield with a check mark: the sign of the panels. */
  function shield(c, cx, cy, size, stops) {
    const q = (p0, p1, p2) => Array.from({ length: 9 }, (_, k) => {
      const t = k / 8;
      const u = 1 - t;
      return [u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0], u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1]];
    });
    const s = size / 2;
    const P = (x, y) => [cx + x * s, cy + y * s];
    const poly = [P(0, -1), P(0.9, -0.66), P(0.9, 0.06), ...q(P(0.9, 0.06), P(0.9, 0.64), P(0, 1)), ...q(P(0, 1), P(-0.9, 0.64), P(-0.9, 0.06)), P(-0.9, -0.66)];
    c.glow(cx, cy, size * 1.1, stops[stops.length - 1][1], 0.5);
    c.polygons([poly.map(([x, y]) => [x + 3, y + 7])], "#000000", 0.35);
    c.polygons([poly], lin(cx - s, cy - s, cx + s, cy + s, stops));
    c.polygons([[P(0, -0.86), P(0.76, -0.58), P(0.76, 0.04), P(0, 0.04)]], "#ffffff", 0.16);
    c.segment(...P(-0.36, 0.02), ...P(-0.1, 0.32), size * 0.13, "#ffffff");
    c.segment(...P(-0.1, 0.32), ...P(0.4, -0.3), size * 0.13, "#ffffff");
  }

  function banner(title, subtitle, colorA, colorB, mark) {
    const c = new Canvas(900, 176);
    ground(c, "banner", () => aurora(c, `${title}${subtitle}`, PAL([colorA, colorB, "#7c4dff", "#19c7ff", "#ff4fd8"]), 12));
    c.glass(18, 18, 864, 140, 32, 0.08);
    const picture = mark ? logo(mark) : null;
    if (picture) {
      // the logo of the payment method on a white disc, so it stands out on any colour
      c.glow(100, 88, 92, "#ffffff", 0.3);
      c.circle(103, 95, 50, "#000000", 0.32);
      c.circle(100, 88, 50, "#ffffff");
      c.image(picture, 100, 88, mark === "ltc" ? 88 : 64);
    } else if (mark === "swap") {
      // two arrows going opposite ways on a white disc: a trade
      c.glow(100, 88, 92, "#ffffff", 0.3);
      c.circle(103, 95, 50, "#000000", 0.32);
      c.circle(100, 88, 50, "#ffffff");
      const arrow = (dir, y, color) => {
        c.segment(100 - dir * 24, y, 100 + dir * 14, y, 8, color);
        c.polygons([[[100 + dir * 30, y], [100 + dir * 12, y - 14], [100 + dir * 12, y + 14]]], color);
      };
      arrow(1, 74, "#19c7a0");
      arrow(-1, 102, "#7c4dff");
    } else shield(c, 100, 88, 92, [[0, "#ffffff"], [0.5, "#bfa8ff"], [1, "#6c4dff"]]);
    c.text(title, 170, 64, fitSize(c, title, 680, 82), { gradient: [[0, "#ffffff"], [1, "#d9ccff"]], glow: { blur: 14, color: "#9b7bff", alpha: 0.6 }, shadow: { dy: 4, blur: 7, alpha: 0.55 } });
    const w = Math.min(600, c.measure(subtitle, 22, "bold", 4) + 44);
    c.round(170, 102, w, 40, 20, "#000000", 0.28);
    c.shape((px, py) => Math.abs(roundSdf(170, 102, w, 40, 20)(px, py) + 1) - 0.9, 168, 100, 170 + w + 2, 144, lin(170, 102, 170 + w, 142, [[0, "#ffffff"], [1, "#9aa4ff"]]), 0.35);
    c.text(subtitle, 170 + w / 2, 122, 22, { align: "center", spacing: 4, gradient: [[0, "#fff3b0"], [1, "#ffc93c"]] });
    return c.png();
  }

  /* The welcome picture: a background, a foreground (glass, avatar, texts) and the moving parts. */
  /* a picture cut to fill W x H (like a "cover" background), averaged when it is shrunk */
  function coverCanvas(img, W, H) {
    const c = new Canvas(W, H, "#000000");
    const scale = Math.max(W / img.w, H / img.h);
    const ox = (img.w * scale - W) / 2, oy = (img.h * scale - H) / 2;
    const step = Math.max(1, Math.floor(1 / scale));
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const sx = Math.min(img.w - 1, Math.floor((x + ox) / scale)), sy = Math.min(img.h - 1, Math.floor((y + oy) / scale));
      let r = 0, g = 0, b = 0, n = 0;
      for (let dy = 0; dy < step && sy + dy < img.h; dy++) for (let dx = 0; dx < step && sx + dx < img.w; dx++) {
        const o = ((sy + dy) * img.w + sx + dx) * 4, a = img.data[o + 3] / 255;
        r += img.data[o] * a; g += img.data[o + 1] * a; b += img.data[o + 2] * a; n++;
      }
      const i = (y * W + x) * 3;
      c.px[i] = r / n; c.px[i + 1] = g / n; c.px[i + 2] = b / n;
    }
    return c;
  }
  const coverPng = (img, W = 720, H = 240) => coverCanvas(img, W, H).png();
  function welcomeScene({ name, server, count, avatar, label, bg: bgImg = null, accent = "", accent2 = "", titleColor = "", textColor = "", confettiOn = true, sparklesOn = true, title = "", sub = "", pill = "" }) {
    const W = 720;
    const H = 240;
    const isHex = (v) => /^#[0-9a-f]{6}$/i.test(v);
    const pal = [...pickPalette(name)];
    // the server's colours: one colour alone paints everything (no pink left), a second one makes the gradients
    const c1 = isHex(accent) ? accent : "";
    const c2 = isHex(accent2) ? accent2 : c1;
    if (c1) {
      pal[2] = c1;
      pal[3] = c1;
      pal[4] = c2;
    }
    const gradA = c1 || "#7c4dff";
    const gradB = c1 ? c2 : "#ff4fd8";
    const textCol = isHex(textColor) ? textColor : "#ffffff";
    const titleBase = isHex(titleColor) ? titleColor : "";
    const titleStops = titleBase ? [[0, rgbHex(mixc(hex(titleBase), [255, 255, 255], 0.55))], [1, titleBase]] : c1 ? [[0, "#ffffff"], [1, rgbHex(mixc(hex(c1), [255, 255, 255], 0.55))]] : TTL([[0, "#ffffff"], [1, "#ffd9a0"]]);
    const titleGlow = titleBase || c1 || "#ffb02e";
    let bg;
    if (bgImg) {
      // the server's own picture, a bit darker so the text stays readable
      bg = coverCanvas(bgImg, W, H);
      for (let i = 0; i < bg.px.length; i++) bg.px[i] *= 0.62;
    } else {
      bg = new Canvas(W, H);
      aurora(bg, `welcome${name}`, pal, 8);
    }

    // The foreground is drawn on black and on white, which gives its exact transparency: it can then be laid over every frame.
    const drawForeground = (c) => {
      c.glass(18, 18, W - 36, H - 36, 34, 0.1);
      c.circle(120, 128, 76, "#000000", 0.3);
      if (avatar) c.avatar(avatar, 118, 120, 140);
      else {
        c.circle(118, 120, 70, lin(48, 50, 188, 190, c1 ? [[0, c1], [1, c2]] : ACC([[0, "#7c8cff"], [1, "#d96bff"]])));
        c.text(initial(name), 118, 120, 70, { align: "center", shadow: { dy: 3, blur: 5, alpha: 0.4 } });
      }
      c.text(cutText(c, name, 460, 38), 222, 112, 38, { color: textCol, shadow: { dy: 3, blur: 6, alpha: 0.5 } });
      c.text(cutText(c, sub || `${label.to} ${server}`, 460, 24, "regular"), 222, 148, 24, { font: "regular", color: textCol, alpha: 0.85 });
      const pillText = pill || `${label.member} #${count}`;
      c.pill(222, 172, c.measure(pillText, 20, "bold", 2) + 40, 36, lin(222, 0, 460, 0, [[0, gradA], [1, gradB]]), pillText, 20, { spacing: 2, glow: gradA });
    };
    const onBlack = new Canvas(W, H, "#000000");
    const onWhite = new Canvas(W, H, "#ffffff");
    drawForeground(onBlack);
    drawForeground(onWhite);
    const overlay = { rgb: new Float32Array(W * H * 3), a: new Float32Array(W * H) };
    for (let i = 0; i < W * H; i++) {
      let alpha = 0;
      for (let k = 0; k < 3; k++) alpha += 1 - (onWhite.px[i * 3 + k] - onBlack.px[i * 3 + k]) / 255;
      alpha = clamp01(alpha / 3);
      overlay.a[i] = alpha;
      for (let k = 0; k < 3; k++) overlay.rgb[i * 3 + k] = alpha > 0.003 ? Math.min(255, onBlack.px[i * 3 + k] / alpha) : 0;
    }
    const rnd = rngOf(`confetti${name}`);
    const confetti = Array.from({ length: 36 }, () => ({ x: rnd() * W, y: rnd() * H, w: 8 + rnd() * 9, h: 4 + rnd() * 4, speed: 1 + Math.floor(rnd() * 2), a: rnd() * Math.PI, spin: (rnd() < 0.5 ? -1 : 1) * (1 + Math.floor(rnd() * 2)), color: (c1 ? [c1, c2, "#ffffff", c1, c2, rgbHex(mixc(hex(c1), [255, 255, 255], 0.5))] : CONF(["#ffd34d", "#ff5ccf", "#5cd5ff", "#7cffb0", "#ffffff", "#ff8a3d"]))[Math.floor(rnd() * 6)], sway: rnd() * 6 }));
    const twinkle = Array.from({ length: 9 }, () => ({ x: 230 + rnd() * 470, y: 26 + rnd() * 190, r: 3 + rnd() * 5, phase: rnd() }));

    /* The picture at time t in [0, 1): everything moves in a loop. */
    const render = (t) => {
      const c = bg.clone();
      const pulse = 0.5 + 0.5 * Math.sin(2 * Math.PI * t);
      c.glow(118, 120, 118 + 16 * pulse, pal[2], 0.45 + 0.25 * pulse);
      for (const k of confettiOn ? confetti : []) {
        const y = ((k.y + t * H * k.speed) % (H + 40)) - 20;
        const x = k.x + Math.sin(2 * Math.PI * t * k.speed + k.sway) * 10;
        c.confetti(x, y, k.w, k.h, k.a + 2 * Math.PI * t * k.spin, k.color, 0.9);
      }
      for (let i = 0; i < W * H; i++) { // the foreground over it
        const al = overlay.a[i];
        if (al > 0.003) {
          const j = i * 3;
          c.px[j] += (overlay.rgb[j] - c.px[j]) * al;
          c.px[j + 1] += (overlay.rgb[j + 1] - c.px[j + 1]) * al;
          c.px[j + 2] += (overlay.rgb[j + 2] - c.px[j + 2]) * al;
        }
      }
      c.ring(118, 120, 77 + 2 * pulse, 7 + 3 * pulse, lin(40, 40, 200, 200, [[0, pal[3]], [1, pal[4]]])); // over the avatar's shadow: it shines
      // moving shine across the title
      const bandX = 214 + (t * 1.6 - 0.3) * 470;
      const head = title || label.welcome;
      c.text(head, 222, 64, fitSize(c, head, 460, 60), {
        spacing: 3,
        paint: (top, base) => {
          const g = lin(0, top, 0, base, titleStops);
          return (x, y) => mixc(g(x, y), [255, 255, 255], Math.max(0, 1 - Math.abs(x - bandX - (y - top) * 0.7) / 60) * 0.9);
        },
        glow: { blur: 14, color: titleGlow, alpha: 0.5 },
        shadow: { dy: 4, blur: 8, alpha: 0.5 },
      });
      const orbit = 2 * Math.PI * t - Math.PI / 2;
      if (sparklesOn) c.sparkle(118 + Math.cos(orbit) * 92, 120 + Math.sin(orbit) * 92, 9, "#ffffff", 0.95);
      for (const k of sparklesOn ? twinkle : []) c.sparkle(k.x, k.y, k.r * (0.35 + 0.65 * Math.abs(Math.sin(Math.PI * (t * 2 + k.phase)))), "#ffffff", 0.85);
      return c;
    };
    return { render, w: W, h: H };
  }
  const welcome = (opts) => welcomeScene(opts).render(0.3).png();
  const FRAMES = 24;
  const welcomeAnimated = (opts) => {
    const scene = welcomeScene(opts);
    return encodeGif(Array.from({ length: FRAMES }, (_, f) => scene.render(f / FRAMES)), 5);
  };

  /* A picture drawn on black and on white gives its exact transparency, so it can be laid over every frame. */
  function overlayOf(W, H, draw) {
    const onBlack = new Canvas(W, H, "#000000");
    const onWhite = new Canvas(W, H, "#ffffff");
    draw(onBlack);
    draw(onWhite);
    const overlay = { rgb: new Float32Array(W * H * 3), a: new Float32Array(W * H), W, H };
    for (let i = 0; i < W * H; i++) {
      let alpha = 0;
      for (let k = 0; k < 3; k++) alpha += 1 - (onWhite.px[i * 3 + k] - onBlack.px[i * 3 + k]) / 255;
      alpha = clamp01(alpha / 3);
      overlay.a[i] = alpha;
      for (let k = 0; k < 3; k++) overlay.rgb[i * 3 + k] = alpha > 0.003 ? Math.min(255, onBlack.px[i * 3 + k] / alpha) : 0;
    }
    return overlay;
  }
  function layOver(c, overlay) {
    for (let i = 0; i < overlay.W * overlay.H; i++) {
      const al = overlay.a[i];
      if (al > 0.003) {
        const j = i * 3;
        c.px[j] += (overlay.rgb[j] - c.px[j]) * al;
        c.px[j + 1] += (overlay.rgb[j + 1] - c.px[j + 1]) * al;
        c.px[j + 2] += (overlay.rgb[j + 2] - c.px[j + 2]) * al;
      }
    }
  }
  /* A bouncing gift box. t in [0, 1) loops. */
  function giftBox(c, cx, cy, S, t) {
    const phase = Math.abs(Math.sin(2 * Math.PI * t));
    const y0 = cy - phase * S * 0.16;
    c.ellipseSoft(cx, cy + S * 0.62, S * 0.46 * (1 - phase * 0.3), S * 0.06, 10, "#000000", 0.38);
    c.glow(cx, y0 + S * 0.2, S * 0.95, "#ffb02e", 0.25 + 0.15 * phase);
    c.round(cx - 0.43 * S, y0 - 0.02 * S, 0.86 * S, 0.54 * S, 0.07 * S, lin(cx - S / 2, y0, cx + S / 2, y0 + 0.5 * S, [[0, (THEME.a || "#ff6b95")], [1, (THEME.b ? shade(THEME.b, -0.3) : "#d02060")]]));
    c.round(cx - 0.4 * S, y0, 0.18 * S, 0.5 * S, 0.05 * S, "#ffffff", 0.16);
    c.round(cx - 0.49 * S, y0 - 0.2 * S, 0.98 * S, 0.24 * S, 0.06 * S, lin(cx, y0 - 0.2 * S, cx, y0 + 0.04 * S, [[0, (THEME.a ? shade(THEME.a, 0.4) : "#ff9ab6")], [1, (THEME.b || "#e63a73")]]));
    c.round(cx - 0.07 * S, y0 - 0.2 * S, 0.14 * S, 0.74 * S, 2, lin(cx - 0.07 * S, 0, cx + 0.07 * S, 0, [[0, "#fff3b0"], [1, "#ffb02e"]]));
    for (const dir of [-1, 1]) {
      c.ellipse(cx + dir * 0.16 * S, y0 - 0.27 * S, 0.15 * S, 0.095 * S, lin(cx, y0 - 0.4 * S, cx, y0 - 0.15 * S, [[0, "#fff3b0"], [1, "#ffb02e"]]));
      c.ellipse(cx + dir * 0.16 * S, y0 - 0.27 * S, 0.08 * S, 0.045 * S, "#c2740a", 0.55);
    }
    c.circle(cx, y0 - 0.22 * S, 0.065 * S, lin(cx, y0 - 0.3 * S, cx, y0 - 0.15 * S, [[0, "#ffe27a"], [1, "#e0971a"]]));
  }
  /* The "GIVEAWAY" banner: a gift that bounces, confetti, sparkles, a shine over the title. */
  function giveawayScene({ prize, winners, host, label }) {
    const W = 720;
    const H = 240;
    const pal = PAL(["#2a1250", "#6a2a8a", "#ffb02e", "#ff5ccf", "#7a6bff"]);
    const bg = new Canvas(W, H);
    ground(bg, "giveaway", () => aurora(bg, `giveaway${prize}`, pal, 8));
    const overlay = overlayOf(W, H, (c) => {
      c.glass(18, 18, W - 36, H - 36, 34, 0.1);
      c.text(cutText(c, prize, 450, 46), 232, 128, fitSize(c, cutText(c, prize, 450, 46), 450, 46), { shadow: { dy: 3, blur: 6, alpha: 0.5 } });
      const pill = `${winners} ${winners > 1 ? label.winnersMany : label.winnersOne}`;
      c.pill(232, 164, c.measure(pill, 20, "bold", 2) + 40, 36, lin(232, 0, 470, 0, ACC([[0, "#7c4dff"], [1, "#ff4fd8"]])), pill, 20, { spacing: 2, glow: ACC1("#7c4dff") });
      if (host) c.text(cutText(c, `${label.by} ${host}`, 300, 20, "regular"), 700 - 22, 182, 20, { align: "right", font: "regular", alpha: 0.8 });
    });
    const rnd = rngOf(`gwconfetti${prize}`);
    const confetti = Array.from({ length: 34 }, () => ({ x: rnd() * W, y: rnd() * H, w: 8 + rnd() * 9, h: 4 + rnd() * 4, speed: 1 + Math.floor(rnd() * 2), a: rnd() * Math.PI, spin: (rnd() < 0.5 ? -1 : 1) * (1 + Math.floor(rnd() * 2)), color: CONF(["#ffd34d", "#ff5ccf", "#5cd5ff", "#7cffb0", "#ffffff", "#ff8a3d"])[Math.floor(rnd() * 6)], sway: rnd() * 6 }));
    const twinkle = Array.from({ length: 8 }, () => ({ x: 230 + rnd() * 470, y: 26 + rnd() * 190, r: 3 + rnd() * 5, phase: rnd() }));
    const render = (t) => {
      const c = bg.clone();
      for (const k of CONFN(1) ? confetti : []) c.confetti(k.x + Math.sin(2 * Math.PI * t * k.speed + k.sway) * 10, ((k.y + t * H * k.speed) % (H + 40)) - 20, k.w, k.h, k.a + 2 * Math.PI * t * k.spin, k.color, 0.9);
      layOver(c, overlay);
      giftBox(c, 118, 112, 112, t);
      const bandX = 224 + (t * 1.6 - 0.3) * 470;
      c.text(label.title, 232, 70, fitSize(c, label.title, 450, 54, "bold", 4), {
        spacing: 4,
        paint: (top, base) => {
          const g = lin(0, top, 0, base, TTL([[0, "#fff3b0"], [1, "#ffb02e"]]));
          return (x, y) => mixc(g(x, y), [255, 255, 255], Math.max(0, 1 - Math.abs(x - bandX - (y - top) * 0.7) / 55) * 0.9);
        },
        glow: { blur: 14, color: GLW("#ffb02e"), alpha: 0.5 },
        shadow: { dy: 4, blur: 8, alpha: 0.5 },
      });
      const orbit = 2 * Math.PI * t;
      if (THEME.sparkles !== false) c.sparkle(118 + Math.cos(orbit) * 84, 112 + Math.sin(orbit) * 70, 8, "#ffffff", 0.9);
      for (const k of THEME.sparkles !== false ? twinkle : []) c.sparkle(k.x, k.y, k.r * (0.35 + 0.65 * Math.abs(Math.sin(Math.PI * (t * 2 + k.phase)))), "#ffffff", 0.85);
      return c;
    };
    return { render };
  }
  const giveawayAnimated = (opts) => {
    const scene = giveawayScene(opts);
    return encodeGif(Array.from({ length: 24 }, (_, f) => scene.render(f / 24)), 5);
  };
  /* The card of the end: a crown over the first winner, the names, how many entered. */
  function giveawayEnd({ prize, winners, count, label }) {
    const c = new Canvas(720, 240);
    ground(c, "giveaway", () => aurora(c, `gwend${prize}`, PAL(["#2b1604", "#7a3a0c", "#ffd34d", "#ff8a3d", "#fff0a0"]), 12));
    const r = rngOf(`gwendconfetti${prize}`);
    for (let k = 0; k < CONFN(40); k++) c.confetti(r() * 720, r() * 240, 8 + r() * 10, 4 + r() * 5, r() * Math.PI, CONF(["#ffd34d", "#ff5ccf", "#5cd5ff", "#7cffb0", "#ffffff", "#ff8a3d"])[Math.floor(r() * 6)], 0.55 + r() * 0.4);
    c.glass(18, 18, 684, 204, 34, 0.1);
    const first = winners[0];
    if (first) {
      portrait(c, 124, 132, 112, first.name, first.avatar, GLD(), GLW("#ffb02e"));
      const crown = [[-36, 24], [-36, -6], [-18, 12], [0, -20], [18, 12], [36, -6], [36, 24]].map(([x, y]) => [124 + x, 56 + y]);
      c.polygons([crown.map(([x, y]) => [x + 2, y + 5])], "#000000", 0.3);
      c.polygons([crown], lin(88, 36, 160, 80, [[0, "#fff3b0"], [0.5, "#ffc93c"], [1, "#e08a1a"]]));
      for (const [x, y] of [[-36, -6], [0, -20], [36, -6]]) c.circle(124 + x, 56 + y, 4.5, "#ffffff", 0.95);
    }
    const title = winners.length > 1 ? label.winnersMany : winners.length === 1 ? label.winnersOne : label.noWinner;
    c.text(title, 226, 56, fitSize(c, title, 450, 48, "bold", 4), { spacing: 4, gradient: GLD(), glow: { blur: 14, color: GLW("#ffb02e"), alpha: 0.55 }, shadow: { dy: 4, blur: 8, alpha: 0.55 } });
    const shownNames = winners.length > 3 ? winners.slice(0, 2) : winners.slice(0, 3);
    shownNames.forEach((w, n) => c.text(cutText(c, w.name, 440, 28), 226, 98 + n * 32, 28, { shadow: { dy: 2, blur: 4, alpha: 0.5 } }));
    if (winners.length > 3) c.text(`+ ${winners.length - 2}`, 226, 98 + 2 * 32, 24, { font: "regular", alpha: 0.85 });
    if (!winners.length) c.text(cutText(c, prize, 440, 30), 226, 110, 30, { font: "regular", alpha: 0.9 });
    const pillText = `${count} ${label.entries}`;
    c.pill(226, 192, c.measure(pillText, 18, "bold", 2) + 36, 30, lin(226, 0, 440, 0, ACC([[0, "#7c4dff"], [1, "#ff4fd8"]])), pillText, 18, { spacing: 2, glow: ACC1("#7c4dff") });
    if (winners.length) c.text(cutText(c, prize, 250, 20, "regular"), 700 - 22, 207, 20, { align: "right", font: "regular", alpha: 0.85 });
    return c.png();
  }

  /* ---------- animated server emojis: a GIF with a transparent background ---------- */
  const hsv = (h, s, v) => {
    h = ((h % 1) + 1) % 1;
    const i = Math.floor(h * 6);
    const f = h * 6 - i;
    const p = v * (1 - s), q = v * (1 - f * s), u = v * (1 - (1 - f) * s);
    const [r, g, b] = [[v, u, p], [q, v, p], [p, v, u], [p, q, v], [u, p, v], [v, p, q]][i % 6];
    return [r * 255, g * 255, b * 255];
  };
  const toHsv = (r, g, b) => {
    r /= 255; g /= 255; b /= 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    let h = 0;
    if (d) h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return [h / 6, mx ? d / mx : 0, mx];
  };
  const rgbHex = (c) => "#" + c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
  /* A transparent picture (premultiplied colours + coverage). */
  const layer = (w, h) => ({ w, h, c: new Float32Array(w * h * 3), a: new Float32Array(w * h) });
  /* Draws with the Canvas tools on black and on white: the difference gives the transparency of every pixel. */
  function matte(w, h, draw) {
    const k = new Canvas(w, h, "#000000");
    draw(k);
    const wh = new Canvas(w, h, "#ffffff");
    draw(wh);
    const L = layer(w, h);
    for (let i = 0; i < w * h; i++) {
      const a = clamp01(1 - (wh.px[i * 3] - k.px[i * 3] + wh.px[i * 3 + 1] - k.px[i * 3 + 1] + wh.px[i * 3 + 2] - k.px[i * 3 + 2]) / 765);
      L.a[i] = a;
      for (let j = 0; j < 3; j++) L.c[i * 3 + j] = Math.max(0, Math.min(255 * a, k.px[i * 3 + j])); // black background: already premultiplied
    }
    return L;
  }
  /* "over": puts colour col (0-255) with coverage al on top of pixel i */
  const over = (L, i, r, g, b, al) => {
    if (al <= 0) return;
    const keep = 1 - al;
    L.c[i * 3] = r * al + L.c[i * 3] * keep;
    L.c[i * 3 + 1] = g * al + L.c[i * 3 + 1] * keep;
    L.c[i * 3 + 2] = b * al + L.c[i * 3 + 2] * keep;
    L.a[i] = al + L.a[i] * keep;
  };
  /* A decoded image (RGBA) fitted in a square of `size` pixels as a layer; big pictures are averaged first (no jagged edges). */
  function spriteFromImage(img, size, margin = 6) {
    const box = size - margin * 2;
    const scale = Math.min(box / img.w, box / img.h);
    const tw = Math.max(1, Math.round(img.w * scale)), th = Math.max(1, Math.round(img.h * scale));
    const L = layer(size, size);
    const ox = Math.floor((size - tw) / 2), oy = Math.floor((size - th) / 2);
    for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
      const sx0 = (x / tw) * img.w, sx1 = ((x + 1) / tw) * img.w, sy0 = (y / th) * img.h, sy1 = ((y + 1) / th) * img.h;
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      const stepX = Math.max(1, (sx1 - sx0) / 4), stepY = Math.max(1, (sy1 - sy0) / 4);
      for (let v = sy0 + stepY / 2; v < sy1; v += stepY) for (let u = sx0 + stepX / 2; u < sx1; u += stepX) {
        const o = (Math.min(img.h - 1, Math.floor(v)) * img.w + Math.min(img.w - 1, Math.floor(u))) * 4;
        const pa = img.data[o + 3] / 255;
        r += img.data[o] * pa; g += img.data[o + 1] * pa; b += img.data[o + 2] * pa; a += pa; n++;
      }
      const i = (oy + y) * size + ox + x;
      L.a[i] = a / n;
      L.c[i * 3] = r / n; L.c[i * 3 + 1] = g / n; L.c[i * 3 + 2] = b / n;
    }
    return L;
  }
  const EMOJI_COLORS = {
    or: [[0, "#fff6c2"], [0.45, "#ffcf3c"], [1, "#ff8a1f"]],
    feu: [[0, "#fff27a"], [0.5, "#ff8a1f"], [1, "#ff2d2d"]],
    glace: [[0, "#e9fbff"], [0.5, "#5fd8ff"], [1, "#2a6bff"]],
    violet: [[0, "#ffd1ff"], [0.5, "#c06bff"], [1, "#6a3dff"]],
    vert: [[0, "#e6ffd1"], [0.5, "#4dff8a"], [1, "#0bbf6b"]],
    rose: [[0, "#ffe0f0"], [0.5, "#ff6bc1"], [1, "#ff2d7a"]],
    blanc: [[0, "#ffffff"], [1, "#d6dcff"]],
    rainbow: null,
  };
  /* The still picture of a text emoji: big letters with a gradient, a dark outline and a soft glow, on an optional badge. */
  function emojiTextSprite({ text, color = "violet", bg = "rond", size = 128 }) {
    const str = String(text || "?").slice(0, 8);
    const S = size, m = S / 2;
    return matte(S, S, (c) => {
      const stops = color in EMOJI_COLORS ? EMOJI_COLORS[color] : EMOJI_COLORS.violet;
      const ring = stops || [[0, "#ff7be5"], [0.5, "#b388ff"], [1, "#3ad1ff"]];
      const deep = hex(ring[ring.length - 1][1]);
      const inner = [[0, rgbHex(deep.map((v) => v * 0.7))], [1, rgbHex(deep.map((v) => v * 0.22))]];
      if (bg === "rond") disc(c, m, m, S * 0.44, inner, ring);
      if (bg === "carre") {
        c.round(S * 0.06 - 4, S * 0.06 - 4, S * 0.88 + 8, S * 0.88 + 8, S * 0.24, "#14092e");
        c.round(S * 0.06, S * 0.06, S * 0.88, S * 0.88, S * 0.22, lin(0, 0, 0, S, ring));
        c.round(S * 0.12, S * 0.12, S * 0.76, S * 0.76, S * 0.17, lin(0, 0, 0, S, inner));
        c.round(S * 0.16, S * 0.14, S * 0.68, S * 0.26, S * 0.12, "#ffffff", 0.12);
      }
      const room = bg === "none" ? S * 0.94 : S * 0.66;
      const fs = fitSize(c, str, room, str.length <= 2 ? S * (bg === "none" ? 0.72 : 0.46) : S * 0.42);
      // on a badge: light letters; alone: letters in the colour
      const letters = bg === "none" ? stops : [[0, "#ffffff"], [0.6, "#f1eaff"], [1, rgbHex(hex(ring[0][1]).map((v) => 180 + v * 0.3))]];
      const paint = letters ? (top, base) => lin(0, top, 0, base, letters) : () => (x) => hsv(x / S, 0.85, 1);
      c.text(str, m, m + 2, fs, { align: "center", paint, shadow: { blur: 3, dx: 0, dy: 3, color: "#000000", alpha: 0.8 }, glow: { blur: Math.max(3, fs * 0.08), color: "#14092e", alpha: 1 } });
    });
  }
  /* sample of a layer at (u, v) with bilinear filtering: [r, g, b, a] premultiplied */
  function sample(S, u, v) {
    const x0 = Math.floor(u - 0.5), y0 = Math.floor(v - 0.5);
    const fx = u - 0.5 - x0, fy = v - 0.5 - y0;
    const out = [0, 0, 0, 0];
    for (const [x, y, wgt] of [[x0, y0, (1 - fx) * (1 - fy)], [x0 + 1, y0, fx * (1 - fy)], [x0, y0 + 1, (1 - fx) * fy], [x0 + 1, y0 + 1, fx * fy]]) {
      if (x < 0 || y < 0 || x >= S.w || y >= S.h || wgt <= 0) continue;
      const i = y * S.w + x;
      out[0] += S.c[i * 3] * wgt; out[1] += S.c[i * 3 + 1] * wgt; out[2] += S.c[i * 3 + 2] * wgt; out[3] += S.a[i] * wgt;
    }
    return out;
  }
  const EMOJI_STYLES = ["rainbow", "shine", "pulse", "bounce", "spin", "rotate", "shake", "glitch", "fire"];
  /* One frame (t from 0 to 1) of an animation of the sprite. */
  function emojiFrame(S, style, t, seed = 1) {
    const W = S.w, H = S.h, cx = W / 2, cy = H / 2;
    const L = layer(W, H);
    const TAU = Math.PI * 2;
    let sx = 1, sy = 1, rot = 0, dx = 0, dy = 0;
    if (style === "pulse") sx = sy = 0.84 + 0.14 * (0.5 - 0.5 * Math.cos(TAU * t));
    if (style === "bounce") {
      const hop = Math.abs(Math.sin(Math.PI * t));
      dy = -hop * H * 0.16;
      const squash = Math.max(0, 1 - hop * 4); // flattened right when it lands
      sx = 1 + 0.14 * squash; sy = 1 - 0.14 * squash;
      dy += (H * 0.07 * squash) * 0.5;
    }
    if (style === "spin") sx = Math.cos(TAU * t);
    if (style === "rotate") rot = TAU * t;
    if (style === "shake") { rot = 0.2 * Math.sin(TAU * t * 4 + 0.6); dx = Math.sin(TAU * t * 6 + 1.1) * 3; sx = sy = 0.9; }
    if (style === "glitch") sx = sy = 0.92;
    if (style === "fire") { sx = sy = 0.7; dy = H * 0.14; }
    if (style === "bounce") sx *= 0.86, sy *= 0.86;
    const r = rngOf(String(seed) + style);
    // behind: flames, a glow, the shadow on the ground
    /* a crown of flames behind the sprite: tongues of red, orange and yellow that grow, shrink and sway, and embers */
    const fireCrown = () => {
      const tongues = 7, mid = (tongues - 1) / 2;
      const params = Array.from({ length: tongues }, (_, k) => {
        const rf = rngOf(`${seed}t${k}`);
        const ph = rf(), sp = 1 + Math.floor(rf() * 2);
        const wave = Math.sin(TAU * (t * sp + ph));
        return {
          x: W * (0.12 + (0.76 * k) / (tongues - 1)),
          r: W * (0.1 + 0.03 * rf()),
          h: H * (0.3 + 0.3 * (1 - Math.abs(k - mid) / mid)) * (0.82 + 0.18 * wave),
          sway: Math.cos(TAU * (t * sp + ph)) * W * 0.05,
        };
      });
      const base = H * 0.7;
      for (const [shrink, col] of [[1, [225, 40, 20]], [0.7, [255, 135, 20]], [0.42, [255, 232, 100]]]) {
        for (const p of params) {
          const r = p.r * shrink, h = p.h * shrink, cyc = base + p.r - r; // the bottoms of the 3 colours line up
          const x0 = Math.max(0, Math.floor(p.x - r - Math.abs(p.sway) - 2)), x1 = Math.min(W, Math.ceil(p.x + r + Math.abs(p.sway) + 2));
          for (let y = Math.max(0, Math.floor(cyc - h - 2)); y < Math.min(H, Math.ceil(cyc + r + 2)); y++) {
            const py = y + 0.5;
            for (let x = x0; x < x1; x++) {
              const px = x + 0.5;
              let d;
              if (py > cyc) d = Math.hypot(px - p.x, py - cyc) - r;
              else {
                const k = clamp01((py - (cyc - h)) / h); // 0 at the tip, 1 at the round part
                const centre = p.x + p.sway * (1 - k) * (1 - k);
                d = Math.abs(px - centre) - r * Math.pow(k, 0.75);
                if (py < cyc - h) d = Math.max(d, cyc - h - py);
              }
              const cover = clamp01(0.5 - d);
              if (cover > 0) over(L, y * W + x, col[0], col[1], col[2], cover);
            }
          }
        }
      }
      const re = rngOf(`${seed}embers`);
      for (let k = 0; k < 9; k++) {
        const x0 = W * (0.15 + 0.7 * re()), ph = re(), rad = 1.4 + re() * 1.4;
        const life = (t * 2 + ph) % 1;
        const px = x0 + Math.sin(TAU * (life + ph)) * 6, py = H * 0.62 - life * H * 0.6;
        const col = life < 0.5 ? [255, 210, 80] : [255, 110, 30];
        for (let y = Math.max(0, Math.floor(py - rad - 1)); y < Math.min(H, Math.ceil(py + rad + 1)); y++) for (let x = Math.max(0, Math.floor(px - rad - 1)); x < Math.min(W, Math.ceil(px + rad + 1)); x++) {
          const cover = clamp01(0.5 - (Math.hypot(x + 0.5 - px, y + 0.5 - py) - rad));
          if (cover > 0) over(L, y * W + x, col[0], col[1], col[2], cover * (1 - life * 0.5));
        }
      }
    };
    if (style === "fire") fireCrown();
    if (style === "pulse") {
      const glow = 0.25 + 0.35 * (0.5 - 0.5 * Math.cos(TAU * t));
      const avg = [0, 0, 0];
      let n = 0;
      for (let i = 0; i < W * H; i++) if (S.a[i] > 0.5) { avg[0] += S.c[i * 3] / S.a[i]; avg[1] += S.c[i * 3 + 1] / S.a[i]; avg[2] += S.c[i * 3 + 2] / S.a[i]; n++; }
      const col = n ? avg.map((v) => v / n) : [255, 255, 255];
      const rad = W * 0.5;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy) / rad;
        if (d < 1) over(L, y * W + x, col[0], col[1], col[2], glow * (1 - d) ** 2);
      }
    }
    if (style === "bounce") {
      const hop = Math.abs(Math.sin(Math.PI * t));
      const rx = W * (0.32 - 0.12 * hop), ry = H * 0.045;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const d = Math.hypot((x + 0.5 - cx) / rx, (y + 0.5 - H * 0.93) / ry);
        if (d < 1) over(L, y * W + x, 0, 0, 0, 0.45 * (1 - hop * 0.6) * (1 - d));
      }
    }
    // the sprite itself, moved / turned / squashed, with its colour effect
    const cos = Math.cos(rot), sin = Math.sin(rot);
    const back = style === "spin" && Math.cos(TAU * t) < 0;
    const glitchOn = style === "glitch" && (Math.floor(t * 24) % 6 === 0 || Math.floor(t * 24) % 6 === 3);
    const split = style === "glitch" ? (glitchOn ? 5 : 1.5) : 0;
    const rg = rngOf(`${seed}g${Math.floor(t * 24)}`); // the glitch changes at every frame
    const slice = glitchOn ? Math.floor(rg() * H) : -1;
    const sweep = -0.4 + t * 1.8; // position of the shine band, from left to right
    for (let y = 0; y < H; y++) {
      const shiftRow = glitchOn && Math.abs(y - slice) < 10 ? (slice % 2 ? -8 : 8) : 0;
      for (let x = 0; x < W; x++) {
        // destination -> source
        let ux = x + 0.5 - cx - dx - shiftRow, uy = y + 0.5 - cy - dy;
        const qx = (ux * cos + uy * sin) / (Math.abs(sx) < 0.04 ? 0.04 : Math.abs(sx)), qy = (-ux * sin + uy * cos) / sy;
        let u = qx + cx, v = qy + cy;
        if (style === "fire") u += Math.sin(v * 0.18 + TAU * t * 2) * 1.2;
        if (u < -1 || v < -1 || u > W + 1 || v > H + 1) continue;
        let px = sample(S, back ? W - u : u, v);
        if (split) {
          const a = sample(S, u + split, v), b = sample(S, u - split, v);
          px = [a[0], px[1], b[2], Math.max(a[3], px[3], b[3])];
        }
        const al = px[3];
        if (al < 0.01) continue;
        let col = [px[0] / al, px[1] / al, px[2] / al];
        if (split) col = [px[0] / Math.max(al, 0.01), px[1] / Math.max(al, 0.01), px[2] / Math.max(al, 0.01)].map((c) => Math.min(255, c));
        if (style === "rainbow") {
          const [h, s, vv] = toHsv(col[0], col[1], col[2]);
          col = s < 0.15 && vv > 0.6 ? hsv(t + u / W * 0.6, 0.65, vv) : hsv(h + t, Math.max(s, 0.35), vv);
        }
        if (style === "shine") {
          const band = Math.exp(-(((u / W - sweep) + (v / H) * 0.45) ** 2) / 0.004);
          col = col.map((c) => c + (255 - c) * band * 0.85);
        }
        if (style === "spin") {
          const light = 0.65 + 0.35 * Math.abs(Math.cos(TAU * t));
          col = col.map((c) => c * light);
        }
        if (style === "fire") col = [Math.min(255, col[0] * 1.05 + 10), col[1], col[2] * 0.9];
        over(L, y * W + x, col[0], col[1], col[2], Math.min(1, al));
      }
    }
    // in front: sparkles
    if (style === "shine" || style === "rainbow") {
      for (let k = 0; k < 5; k++) {
        const px = W * (0.12 + 0.76 * r()), py = H * (0.12 + 0.76 * r()), ph = r();
        const tw = Math.max(0, Math.sin(TAU * (t * 2 + ph)));
        const len = 4 + 7 * tw;
        if (tw < 0.05) continue;
        for (let y = Math.floor(py - len); y <= Math.ceil(py + len); y++) for (let x = Math.floor(px - len); x <= Math.ceil(px + len); x++) {
          if (x < 0 || y < 0 || x >= W || y >= H) continue;
          const ax = Math.abs(x + 0.5 - px), ay = Math.abs(y + 0.5 - py);
          const v = Math.max(clamp01(1 - ay / 1.3) * clamp01(1 - ax / len), clamp01(1 - ax / 1.3) * clamp01(1 - ay / len));
          if (v > 0) over(L, y * W + x, 255, 255, 240, v * tw);
        }
      }
    }
    return L;
  }
  /* Frames (layers) -> GIF whose background is transparent. Half-covered edge pixels are mixed with Discord's dark grey. */
  function encodeGifAlpha(frames, delayCs = 5, bgColor = [49, 51, 56]) {
    const w = frames[0].w, h = frames[0].h;
    const flat = frames.map((L) => {
      const rgb = new Uint8Array(w * h * 3);
      const on = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i++) {
        const a = L.a[i];
        if (a < 0.4) continue;
        on[i] = 1;
        for (let k = 0; k < 3; k++) rgb[i * 3 + k] = Math.max(0, Math.min(255, Math.round(L.c[i * 3 + k] + bgColor[k] * (1 - a))));
      }
      return { rgb, on };
    });
    const sample = [];
    const stride = Math.max(1, Math.ceil((w * h * frames.length) / 60000));
    let n = 0;
    for (const f of flat) for (let i = 0; i < w * h; i++) if (f.on[i] && n++ % stride === 0) sample.push(f.rgb[i * 3], f.rgb[i * 3 + 1], f.rgb[i * 3 + 2]);
    if (!sample.length) sample.push(0, 0, 0);
    const palette = medianCut(Uint8Array.from(sample), 255);
    while (palette.length < 255) palette.push([0, 0, 0]);
    const lut = new Int16Array(32768).fill(-1);
    const nearest = (r, g, b) => {
      const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      if (lut[key] >= 0) return lut[key];
      let best = 0, bd = Infinity;
      for (let i = 0; i < 255; i++) {
        const d = (palette[i][0] - r) ** 2 + (palette[i][1] - g) ** 2 + (palette[i][2] - b) ** 2;
        if (d < bd) { bd = d; best = i; }
      }
      return (lut[key] = best);
    };
    const head = Buffer.alloc(13);
    head.write("GIF89a", 0, "ascii");
    head.writeUInt16LE(w, 6);
    head.writeUInt16LE(h, 8);
    head[10] = 0xf7;
    const table = Buffer.alloc(768);
    palette.forEach((c, i) => { table[i * 3] = c[0]; table[i * 3 + 1] = c[1]; table[i * 3 + 2] = c[2]; });
    const parts = [head, table, Buffer.from([0x21, 0xff, 0x0b, ...Buffer.from("NETSCAPE2.0", "ascii"), 3, 1, 0, 0, 0])];
    for (const f of flat) {
      const idx = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i++) idx[i] = f.on[i] ? nearest(f.rgb[i * 3], f.rgb[i * 3 + 1], f.rgb[i * 3 + 2]) : 255;
      // disposal 2 (cleared before the next frame) + transparent colour 255
      parts.push(Buffer.from([0x21, 0xf9, 0x04, 0x09, delayCs & 255, delayCs >> 8, 255, 0]));
      const desc = Buffer.alloc(10);
      desc[0] = 0x2c;
      desc.writeUInt16LE(w, 5);
      desc.writeUInt16LE(h, 7);
      parts.push(desc, Buffer.from([8]), lzw(idx, 8));
    }
    parts.push(Buffer.from([0x3b]));
    return Buffer.concat(parts);
  }

  /* ---------- the server's own emoji pack: icons drawn for a trading / middleman server ---------- */
  const scalePoly = (poly, cx, cy, k) => poly.map(([x, y]) => [cx + (x - cx) * k, cy + (y - cy) * k]);
  const starPoly = (cx, cy, ro, ri, n = 5, turn = -Math.PI / 2) => Array.from({ length: n * 2 }, (_, k) => {
    const a = turn + (Math.PI / n) * k;
    const r = k % 2 ? ri : ro;
    return [cx + Math.cos(a) * r, cy + Math.sin(a) * r];
  });
  const PURPLE = [[0, "#c9a6ff"], [0.5, "#7c4dff"], [1, "#3f1aa8"]];
  const GOLDY = [[0, "#fff6c2"], [0.45, "#ffcf3c"], [1, "#e8780f"]];
  /* a shape with a dark outline, a gradient and a light reflection on its top half */
  function glossy(c, polys, stops, { outline = "#14092e", width = 5, shine = 0.22 } = {}) {
    const all = polys.flat();
    const minY = Math.min(...all.map((p) => p[1])), maxY = Math.max(...all.map((p) => p[1]));
    const cx = all.reduce((s, p) => s + p[0], 0) / all.length, cy = (minY + maxY) / 2;
    const k = 1 + width / Math.max(20, (maxY - minY) / 2);
    c.polygons(polys.map((p) => scalePoly(p, cx, cy, k)), outline);
    c.polygons(polys, lin(0, minY, 0, maxY, stops));
    const top = minY + (maxY - minY) * 0.42;
    if (shine) c.polygons(polys.map((p) => scalePoly(p, cx, cy, 0.86).map(([x, y]) => [x, Math.min(y, top)])), "#ffffff", shine);
  }
  const check = (c, pts, w, color = "#ffffff") => {
    for (let k = 0; k < pts.length - 1; k++) c.segment(pts[k][0], pts[k][1], pts[k + 1][0], pts[k + 1][1], w + 7, "#14092e");
    for (let k = 0; k < pts.length - 1; k++) c.segment(pts[k][0], pts[k][1], pts[k + 1][0], pts[k + 1][1], w, color);
  };
  const disc = (c, cx, cy, r, stops, ringStops) => {
    c.circle(cx, cy, r + 4, "#14092e");
    c.circle(cx, cy, r, lin(0, cy - r, 0, cy + r, ringStops || stops));
    c.circle(cx, cy, r * 0.82, lin(0, cy - r, 0, cy + r, stops));
    c.ellipse(cx, cy - r * 0.42, r * 0.58, r * 0.3, "#ffffff", 0.18);
  };
  const EMOJI_PACK = [
    { id: "kazuki", name: "logo", label: "Logo AZ", style: "shine" },
    { id: "vouch", name: "star", label: "Étoile", style: "spin" },
    { id: "trade", name: "trade", label: "Trade", style: "pulse" },
    { id: "verified", name: "verified", label: "Vérifié", style: "shine" },
    { id: "scam", name: "scam", label: "Scam", style: "shake" },
    { id: "og", name: "vip", label: "VIP", style: "shine" },
    { id: "ticket", name: "ticket", label: "Ticket", style: "bounce" },
    { id: "value", name: "premium", label: "Premium", style: "shine" },
    { id: "win", name: "win", label: "W", style: "pulse" },
    { id: "lose", name: "lose", label: "L", style: "shake" },
  ];
  function emojiIconSprite(id, size = 128) {
    const S = size, m = S / 2;
    return matte(S, S, (c) => {
      const big = (str, y, fs, stops) => c.text(str, m, y, fs, { align: "center", paint: (top, base) => lin(0, top, 0, base, stops), shadow: { blur: 3, dy: 3, color: "#000000", alpha: 0.8 }, glow: { blur: 4, color: "#14092e", alpha: 1 } });
      if (id === "kazuki") {
        disc(c, m, m, S * 0.44, [[0, "#5b2bd6"], [1, "#1d0b4f"]], [[0, "#ff7be5"], [0.5, "#b388ff"], [1, "#3ad1ff"]]);
        big("AZ", m + 2, fitSize(c, "AZ", S * 0.62, S * 0.42), [[0, "#ffffff"], [0.55, "#e2d4ff"], [1, "#b388ff"]]);
      } else if (id === "middleman" || id === "verified") {
        if (id === "middleman") {
          const shield = [[m, S * 0.06], [S * 0.88, S * 0.2], [S * 0.84, S * 0.56], [m, S * 0.95], [S * 0.16, S * 0.56], [S * 0.12, S * 0.2]];
          glossy(c, [shield], PURPLE);
          c.polygons([scalePoly(shield, m, S * 0.5, 0.74)], lin(0, 0, 0, S, [[0, "#9b6bff"], [1, "#4a1fb8"]]));
        } else {
          glossy(c, [starPoly(m, m, S * 0.46, S * 0.38, 12)], [[0, "#7fe3ff"], [0.5, "#3a8bff"], [1, "#2a3fc0"]]);
        }
        check(c, [[S * 0.32, S * 0.5], [S * 0.45, S * 0.64], [S * 0.7, S * 0.36]], S * 0.09);
      } else if (id === "vouch") {
        glossy(c, [starPoly(m, S * 0.53, S * 0.46, S * 0.2)], GOLDY, { width: 5, shine: 0.25 });
      } else if (id === "ltc" || id === "paypal") {
        disc(c, m, m, S * 0.44, id === "ltc" ? [[0, "#e9eef7"], [1, "#9aa6bd"]] : [[0, "#ffffff"], [1, "#d6e4ff"]], id === "ltc" ? [[0, "#ffffff"], [1, "#5f6f8f"]] : [[0, "#7fb6ff"], [1, "#1f4fbf"]]);
        const img = logo(id);
        if (img) c.image(img, m, m, S * 0.58);
      } else if (id === "trade") {
        c.round(S * 0.06 - 4, S * 0.06 - 4, S * 0.88 + 8, S * 0.88 + 8, S * 0.24, "#14092e");
        c.round(S * 0.06, S * 0.06, S * 0.88, S * 0.88, S * 0.22, lin(0, 0, 0, S, [[0, "#8a5cff"], [1, "#3f1aa8"]]));
        const arrow = (y, dir, stops) => {
          const x0 = dir > 0 ? S * 0.22 : S * 0.78, x1 = dir > 0 ? S * 0.66 : S * 0.34;
          const head = [[x1 + dir * S * 0.14, y], [x1, y - S * 0.12], [x1, y + S * 0.12]];
          c.polygons([scalePoly(head, x1, y, 1.25)], "#14092e");
          c.segment(x0, y, x1, y, S * 0.13, "#14092e");
          c.segment(x0, y, x1 + dir * 2, y, S * 0.08, lin(0, y - 8, 0, y + 8, stops));
          c.polygons([head], lin(0, y - 12, 0, y + 12, stops));
        };
        arrow(S * 0.36, 1, [[0, "#b6ffd8"], [1, "#16c47a"]]);
        arrow(S * 0.64, -1, [[0, "#c6f2ff"], [1, "#1f9bff"]]);
      } else if (id === "scam") {
        const tri = [[m, S * 0.08], [S * 0.95, S * 0.88], [S * 0.05, S * 0.88]];
        glossy(c, [tri], [[0, "#ff9a8a"], [0.5, "#ff3b3b"], [1, "#a30f1f"]]);
        c.round(m - S * 0.055, S * 0.32, S * 0.11, S * 0.32, S * 0.05, "#ffffff");
        c.circle(m, S * 0.75, S * 0.065, "#ffffff");
      } else if (id === "og") {
        const crown = [[S * 0.08, S * 0.3], [S * 0.3, S * 0.52], [m, S * 0.16], [S * 0.7, S * 0.52], [S * 0.92, S * 0.3], [S * 0.84, S * 0.8], [S * 0.16, S * 0.8]];
        glossy(c, [crown], GOLDY);
        c.round(S * 0.16, S * 0.74, S * 0.68, S * 0.12, 4, lin(0, S * 0.74, 0, S * 0.86, [[0, "#ffe27a"], [1, "#c45f0a"]]));
        for (const [x, y, col] of [[S * 0.08, S * 0.3, "#ff4fd8"], [m, S * 0.16, "#3ad1ff"], [S * 0.92, S * 0.3, "#ff4fd8"]]) { c.circle(x, y, S * 0.075, "#14092e"); c.circle(x, y, S * 0.05, col); }
        c.circle(m, S * 0.62, S * 0.07, "#14092e"); c.circle(m, S * 0.62, S * 0.05, "#9b6bff");
      } else if (id === "ticket") {
        const notch = (x, y) => Math.hypot(x - S * 0.08, y - m) - S * 0.11;
        const notch2 = (x, y) => Math.hypot(x - S * 0.92, y - m) - S * 0.11;
        const body = roundSdf(S * 0.08, S * 0.22, S * 0.84, S * 0.56, S * 0.1);
        const tk = (x, y) => Math.max(body(x, y), -notch(x, y), -notch2(x, y));
        c.shape((x, y) => tk(x, y) - 4, 0, 0, S, S, "#14092e");
        c.shape(tk, 0, 0, S, S, lin(0, S * 0.22, 0, S * 0.78, [[0, "#ff8ae8"], [0.5, "#b04dff"], [1, "#5a1fd0"]]));
        for (let y = S * 0.3; y < S * 0.72; y += 9) c.segment(S * 0.66, y, S * 0.66, y + 4, 3, "#ffffff", 0.6);
        big("AZ", m + 1, S * 0.24, [[0, "#ffffff"], [1, "#ffd1ff"]]);
      } else if (id === "value") {
        const gem = [[S * 0.28, S * 0.14], [S * 0.72, S * 0.14], [S * 0.94, S * 0.38], [m, S * 0.92], [S * 0.06, S * 0.38]];
        glossy(c, [gem], [[0, "#d9fbff"], [0.5, "#38d6ff"], [1, "#1a5fd6"]], { shine: 0 });
        c.polygons([[[S * 0.06, S * 0.38], [S * 0.94, S * 0.38], [S * 0.72, S * 0.14], [S * 0.28, S * 0.14]]], lin(0, S * 0.14, 0, S * 0.38, [[0, "#ffffff"], [1, "#9cecff"]]), 0.75);
        c.polygons([[[S * 0.32, S * 0.38], [S * 0.68, S * 0.38], [m, S * 0.92]]], "#ffffff", 0.22);
        c.segment(S * 0.06, S * 0.38, S * 0.94, S * 0.38, 2, "#14092e", 0.6);
      } else if (id === "win" || id === "lose") {
        const green = id === "win";
        disc(c, m, m, S * 0.44, green ? [[0, "#4dff9a"], [1, "#0a8f4f"]] : [[0, "#ff7a7a"], [1, "#b0122a"]], green ? [[0, "#d6ffe6"], [1, "#0b6b3c"]] : [[0, "#ffd6d6"], [1, "#7a0b1c"]]);
        big(green ? "W" : "L", m + 2, S * 0.5, [[0, "#ffffff"], [1, green ? "#d6ffe6" : "#ffe0e0"]]);
      }
    });
  }

  return { setTheme, setBackdrop, coverPng, emojiIconSprite, EMOJI_PACK, emojiTextSprite, spriteFromImage, emojiFrame, encodeGifAlpha, EMOJI_STYLES, Canvas, decodePng, encodeGif, logo, giveawayAnimated, giveawayEnd, banner, rank, xpStep, leaderboard, levelUp, coin, dice, eightBall, quizCard, welcome, welcomeAnimated, shield, measure: (s, size, font) => new Canvas(1, 1).measure(s, size, font), ascii: (s) => String(s ?? "") };
})();

/* =====================================================
   PART 3: MULTITOOLS (levels, moderation, welcome, roles, fun, logs, security)
   Separate from the middleman: its own file (tools.json), switched off with TOOLS=off.
===================================================== */

const tools = (() => {
  const fs = require("fs");
  const path = require("path");
  const {
    ActionRowBuilder,
    AttachmentBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelType,
    EmbedBuilder,
    Events,
    MessageFlags,
    ModalBuilder,
    PermissionFlagsBits: P,
    SlashCommandBuilder,
    StringSelectMenuBuilder,
    TextInputBuilder,
    TextInputStyle,
    UserSelectMenuBuilder,
  } = require("discord.js");

  const ON = !/^(off|no|false|0)$/i.test(String(process.env.TOOLS || "on").trim());
  // the middleman (tickets LTC / PayPal, vouches, stats): off unless MIDDLEMAN=on in the .env
  const MM_ON = /^(on|yes|true|1)$/i.test(String(process.env.MIDDLEMAN || "off").trim());
  const MM_ONLY = new Set(["mmstats"]);
  const FR = String(process.env.TOOLS_LANG || "fr").trim().toLowerCase() !== "en";
  const t = (fr, en) => (FR ? fr : en);
  const ephemeral = MessageFlags.Ephemeral;
  const FILE = path.join(process.env.DATA_DIR || __dirname, "tools.json");

  /* ---------- storage ---------- */
  const BADWORDS_DEFAULT = () => ["ntm", "fdp", "tg", "ftg", "pd", "connard", "connasse", "enculé", "salope", "pute", "batard", "bâtard", "nique ta mère", "ta mère la", "fils de pute", "abruti", "débile", "fuck", "bitch", "motherfucker", "nigga", "nigger", "negro", "pédé", "gouine", "suce"];
  const CROSS_VALUES = () => [
    { id: "less", label: t("Petit trade (moins de 10€)", "Small trade (under 10€)"), roles: [] },
    { id: "more", label: t("Trade moyen (10 à 50€)", "Medium trade (10 to 50€)"), roles: [] },
    { id: "color", label: t("Gros trade (50 à 200€)", "Big trade (50 to 200€)"), roles: [] },
    { id: "dragon", label: t("Très gros trade (200€ et plus)", "Very big trade (200€ and more)"), roles: [] },
    { id: "og", label: t("Objet rare ou premium", "Rare or premium item"), roles: [] },
  ];
  // the labels of the first version (Steal a Brainrot) are renamed; the roles stay
  const OLD_CROSS = { "Moins de Garama": "less", "Plus de Garama": "more", "Garama color value": "color", "Dragon value": "dragon", "OG value": "og" };
  // the positions of /recrutement at the start (changeable)
  const rcCommon = () => [
    { label: t("Ton âge et ton pays ?", "Your age and country?"), long: false, required: true },
    { label: t("Pourquoi veux-tu rejoindre le staff ?", "Why do you want to join the staff?"), long: true, required: true },
    { label: t("Ton expérience (autres serveurs, rôles…) ?", "Your experience (other servers, roles…)?"), long: true, required: true },
    { label: t("Tes disponibilités (jours et heures) ?", "Your availability (days and hours)?"), long: false, required: true },
  ];
  const RC_DEFAULT_POSITIONS = () => [
    { id: "support", name: "Support", emoji: "🎧", description: t("Aider les membres et répondre aux tickets", "Help members and answer tickets"), roleId: "", open: true, questions: [...rcCommon(), { label: t("Un membre est perdu dans un ticket : tu fais quoi ?", "A member is lost in a ticket: what do you do?"), long: true, required: true }] },
    { id: "animateur", name: "Animateur", emoji: "🎉", description: t("Organiser des events, des jeux et des giveaways", "Run events, games and giveaways"), roleId: "", open: true, questions: [...rcCommon(), { label: t("Quels events proposerais-tu ?", "Which events would you run?"), long: true, required: true }] },
    { id: "moderateur", name: "Modérateur", emoji: "🛡️", description: t("Faire respecter les règles, garder un chat sain", "Enforce the rules, keep the chat clean"), roleId: "", open: true, questions: [...rcCommon(), { label: t("Deux membres s'insultent : tu fais quoi ?", "Two members insult each other: what do you do?"), long: true, required: true }] },
  ];
  const defaults = () => ({
    xp: {},
    warns: {},
    polls: {},
    giveaways: {},
    locks: {},
    claims: {},
    crosstrades: {},
    crossStats: { opened: 0, done: 0 },
    indexStats: { opened: 0, done: 0 },
    vouches: {},
    vouchN: 0,
    scams: {}, // user id -> { reason, proof, by, at }
    staffStats: {}, // user id -> { ct, ix } trades and indexes done
    coins: {}, // user id -> coins
    daily: {}, // user id -> { at, streak }
    invites: {}, // inviter id -> { joins, left }
    invitedBy: {}, // member id -> inviter id
    idle: {}, // ticket channel id -> { warnAt, msgId }
    tks: {}, // /ticket channel id -> { type, user, n, at, claimed }
    recruit: { apps: {}, n: 0, last: {}, history: {}, blacklist: {} }, // /recrutement and /staff
    tkN: 0,
    voc: { hubs: [], rooms: {} },
    setup: { items: [], voiceItems: [], levelRoles: [], autoWelcome: false },
    cfg: {
      levels: { on: true, rewards: [], announce: true, ignored: [], channelId: "", quizXp: 50, stack: false, xpChannelId: "", xpStep: 100, boardChannelId: "", boardMsgId: "", voiceOn: true, voiceXp: 8, voiceMinPeople: 2 },
      // card / leaveCard: the picture under the message; title, leaveTitle, color: its look; bg, leaveBg: its background (a file next to tools.json)
      welcome: { channelId: "", message: "", leave: "", leaveChannelId: "", autorole: "", card: true, leaveCard: true, title: "", leaveTitle: "", color: "", color2: "", titleColor: "", textColor: "", confetti: true, sparkles: true, bg: "", leaveBg: "" },
      logs: { channelId: "" },
      suggest: { channelId: "" },
      translate: { on: true },
      tickets: { inactiveH: 48, closeH: 24 }, // 0 = no automatic closing
      music: { volume: 60 }, // /musique
      backup: { channelId: "", everyH: 24, lastAt: 0 }, // /backup auto
      memberBackup: { roleId: "", title: "", text: "" }, // /backup membres-panel
      casino: { roleId: "", categoryId: "", channels: {}, minBet: 10, maxBet: 5000 }, // /casino (server coins only)
      recruit: { open: true, positions: RC_DEFAULT_POSITIONS(), ranks: [], recruiters: [], baseRoleId: "", reviewChannelId: "", promoChannelId: "", panelChannelId: "", categoryId: "", panels: [], panel: { title: "", description: "", image: "" }, minAccountDays: 30, minServerDays: 3, minLevel: 5, maxWarns: 2, cooldownDays: 0, noWait: true }, // /recrutement (cooldownDays: 0 = apply again at once)
      pfp: { title: "", text: "", image: "" }, // /pfp panel (pictures from wallhaven.cc)
      invites: { channelId: "", message: "", leave: "", fakeDays: 7 }, // /invites salon: who invited each newcomer
      prefix: { char: "." }, // commands written with a prefix: .ban, .rank…
      ticketsys: { seeded: false, types: [], panel: { title: "", description: "", color: "", image: "", style: "buttons" }, panels: [] }, // /ticket: the server's own kinds of tickets
      commandsOnly: { channels: [] },
      eco: { shop: [], perMessage: 2, dailyMin: 100, dailyMax: 200 },
      values: { overrides: {}, panels: [] },
      pings: { roles: {}, made: [], off: [], panels: [] },
      theme: { color: "", color2: "", titleColor: "", textColor: "", confetti: true, sparkles: true }, // the colours of every picture (/theme)
      backgrounds: { all: "", xp: "", levelup: "", rank: "", leaderboard: "", quiz: "", giveaway: "", banner: "", fun: "" }, // file names next to tools.json // ping id -> role id ; made: the roles the bot created (only those are deleted)
      supporter: { tagRole: "", statusRole: "", statusText: "/azari", channelId: "", channels: [], langs: {}, thanks: {} }, // shop: [{ roleId, price }]
      counting: { channelId: "", n: 0, last: "", best: 0 },
      counters: { categoryId: "", members: "", trades: "", vouches: "" },
      badwords: { on: false, words: BADWORDS_DEFAULT(), action: "delete", minutes: 10, channels: [], roles: [] },
      scam: { channelId: "" },
      rules: { roleId: "", channelId: "", msgId: "", everyoneSaw: false, on: false, opened: [], text: null }, // text: { title, body, end, button, color } chosen with /reglement modifier
      index: { roles: {}, auto: {}, prices: {}, cautions: {}, panels: {} }, // prices: index id -> text; panels: index id -> [{ c, m }] posted panels // index id -> role of the people who do that index; auto: the roles the bot made
      cross: { cats: CROSS_VALUES() }, // the value of the trade, lowest first: { id, label, roles: [] }
      vouch: { channelId: "", cooldownH: 24, panelChannelId: "", panelMsgId: "", stickyMsgId: "", roles: [], excluded: [] },
      autoquiz: { on: false, channelId: "", minutes: 30, nextAt: 0 },
      apps: {
        staffRoleId: "",
        mmRoleId: "",
        categoryId: "",
        claim: { xp: 5000, reward: t("Récompense", "Reward") },
        access: { trade: { channelId: "", roleId: "", label: "VIP" }, shop: { channelId: "", roleId: "", label: "Shop VIP" } },
      },
      security: {
        antiSpam: false,
        antiLink: "off",
        antiRaid: false,
        link: { action: "delete", minutes: 10, domains: [], channels: [], roles: [], gifs: true, text: "" },
        spam: { messages: 5, seconds: 5, action: "timeout", minutes: 5, clean: true, mentions: 0, duplicates: 0, caps: 0, emojis: 0, words: 0, channels: [], roles: [] },
      },
    },
  });
  let db = defaults();
  let saveTimer = null;
  /* Reads tools.json. A file written by an older version gets every missing setting filled with its default. */
  function load() {
    let raw = {};
    try {
      raw = JSON.parse(fs.readFileSync(FILE, "utf8")) || {};
    } catch {
      /* first start (or unreadable file): defaults */
    }
    const base = defaults();
    const next = { ...base, ...raw };
    next.cfg = { ...(raw.cfg || {}) };
    for (const key of Object.keys(base.cfg)) next.cfg[key] = { ...base.cfg[key], ...(raw.cfg?.[key] || {}) };
    next.setup = { ...base.setup, ...(raw.setup || {}) };
    next.cfg.apps.claim = { ...base.cfg.apps.claim, ...(raw.cfg?.apps?.claim || {}) };
    // missing, or written by the version where a category was one role: back to the five values
    // missing, empty (saved by the previous version), or one-role categories: back to the five values
    for (const k of ["roles", "auto", "prices", "cautions", "panels"]) if (!next.cfg.index[k] || typeof next.cfg.index[k] !== "object" || Array.isArray(next.cfg.index[k])) next.cfg.index[k] = {};
    if (!Array.isArray(next.cfg.rules.opened)) next.cfg.rules.opened = [];
    if (!Array.isArray(next.cfg.commandsOnly.channels)) next.cfg.commandsOnly.channels = [];
    if (!Array.isArray(next.cfg.eco.shop)) next.cfg.eco.shop = [];
    if (!Array.isArray(next.cfg.values.panels)) next.cfg.values.panels = [];
    if (!next.cfg.pings.roles || typeof next.cfg.pings.roles !== "object" || Array.isArray(next.cfg.pings.roles)) next.cfg.pings.roles = {};
    for (const k of ["made", "off", "panels"]) if (!Array.isArray(next.cfg.pings[k])) next.cfg.pings[k] = [];
    if (!Array.isArray(next.cfg.supporter.channels)) next.cfg.supporter.channels = [];
    if (!next.cfg.supporter.thanks || typeof next.cfg.supporter.thanks !== "object") next.cfg.supporter.thanks = {};
    if (!next.cfg.supporter.langs || typeof next.cfg.supporter.langs !== "object") next.cfg.supporter.langs = {}; // channel id -> "fr" | "en"
    if (next.cfg.supporter.channelId && !next.cfg.supporter.channels.length) next.cfg.supporter.channels = [next.cfg.supporter.channelId]; // older version: one channel
    next.cfg.supporter.channelId = "";
    if (/^\/?kazuki/i.test(String(next.cfg.supporter.statusText || "").trim())) next.cfg.supporter.statusText = "/azari"; // the old name of the server
    if (!next.cfg.values.overrides || typeof next.cfg.values.overrides !== "object" || Array.isArray(next.cfg.values.overrides)) next.cfg.values.overrides = {};
    for (const k of ["words", "channels", "roles"]) if (!Array.isArray(next.cfg.badwords[k])) next.cfg.badwords[k] = k === "words" ? BADWORDS_DEFAULT() : [];
    if (!Array.isArray(next.cfg.vouch.roles)) next.cfg.vouch.roles = [];
    if (!Array.isArray(next.cfg.vouch.excluded)) next.cfg.vouch.excluded = [];
    if (!Array.isArray(next.cfg.cross.cats) || !next.cfg.cross.cats.length || next.cfg.cross.cats.some((x) => !x || !Array.isArray(x.roles) || !x.id || !x.label)) next.cfg.cross.cats = CROSS_VALUES();
    for (const c of next.cfg.cross.cats) if (OLD_CROSS[c.label]) c.label = (CROSS_VALUES().find((x) => x.id === OLD_CROSS[c.label]) || c).label;
    for (const part of ["link", "spam"]) {
      next.cfg.security[part] = { ...base.cfg.security[part], ...(raw.cfg?.security?.[part] || {}) };
      for (const k of ["domains", "channels", "roles"]) if (k in base.cfg.security[part] && !Array.isArray(next.cfg.security[part][k])) next.cfg.security[part][k] = [];
    }
    next.cfg.apps.access = { trade: { ...base.cfg.apps.access.trade, ...(raw.cfg?.apps?.access?.trade || {}) }, shop: { ...base.cfg.apps.access.shop, ...(raw.cfg?.apps?.access?.shop || {}) } };
    next.voc = { ...base.voc, ...(raw.voc || {}) };
    next.crossStats = { ...base.crossStats, ...(raw.crossStats || {}) };
    next.indexStats = { ...base.indexStats, ...(raw.indexStats || {}) };
    if (!Array.isArray(next.voc.hubs)) next.voc.hubs = [];
    if (!next.voc.rooms || typeof next.voc.rooms !== "object") next.voc.rooms = {};
    for (const key of ["xp", "warns", "polls", "giveaways", "locks", "claims", "crosstrades", "vouches", "scams", "idle", "staffStats", "coins", "daily", "invites", "invitedBy", "tks"]) if (!next[key] || typeof next[key] !== "object") next[key] = {};
    for (const [group, keys] of [[next.setup, ["items", "voiceItems", "levelRoles"]], [next.cfg.levels, ["rewards", "ignored"]]]) for (const k of keys) if (!Array.isArray(group[k])) group[k] = [];
    for (const [k, v] of Object.entries(next.vouches)) if (!Array.isArray(v)) delete next.vouches[k];
    if (!Number.isFinite(next.vouchN)) next.vouchN = 0;
    if (!Number.isFinite(next.tkN)) next.tkN = 0;
    delete next.cfg.music.radios; // the radios were removed
    {
      const rc = next.cfg.recruit;
      for (const k of ["ranks", "recruiters", "panels"]) if (!Array.isArray(rc[k])) rc[k] = [];
      if (!Array.isArray(rc.positions)) rc.positions = RC_DEFAULT_POSITIONS();
      rc.positions = rc.positions.filter((x) => x && x.id && x.name).map((x) => ({ emoji: "📋", description: "", roleId: "", open: true, ...x, questions: Array.isArray(x.questions) ? x.questions.filter((q) => q && q.label).slice(0, 5) : [] }));
      if (!rc.noWait) {
        rc.cooldownDays = 0; // no waiting time any more before applying again
        rc.noWait = true;
      }
      rc.panel = { ...base.cfg.recruit.panel, ...(rc.panel && typeof rc.panel === "object" ? rc.panel : {}) };
      next.recruit = { ...base.recruit, ...(raw.recruit || {}) };
      for (const k of ["apps", "last", "history", "blacklist"]) if (!next.recruit[k] || typeof next.recruit[k] !== "object") next.recruit[k] = {};
    }
    delete next.cfg.pfp.boards; // the Pinterest boards were replaced by the search
    if (!next.cfg.casino.channels || typeof next.cfg.casino.channels !== "object" || Array.isArray(next.cfg.casino.channels)) next.cfg.casino.channels = {};
    if (!Number.isFinite(next.cfg.music.volume)) next.cfg.music.volume = 60;
    {
      const ts = next.cfg.ticketsys;
      ts.panel = { ...base.cfg.ticketsys.panel, ...(ts.panel && typeof ts.panel === "object" ? ts.panel : {}) };
      if (!Array.isArray(ts.panels)) ts.panels = [];
      if (!Array.isArray(ts.types)) ts.types = [];
      if (!ts.seeded && !ts.types.length) {
        // the first time: two kinds ready to use, Support and Purchase (changeable or deletable with /ticket)
        const kind = (id, name, emoji, description, message, questions) => ({ id, name, emoji, description, message, color: "", categoryId: "", roles: [], questions, prefix: id, max: 1, ping: true });
        ts.types = [
          kind("support", "Support", "🛠️", t("Une question, un problème, un signalement", "A question, a problem, a report"), t("Bonjour {user} ! Explique-nous ton problème, le staff va te répondre au plus vite.", "Hello {user}! Tell us your problem, the staff will answer soon."), [{ label: t("Quel est ton problème ?", "What is your problem?"), required: true, long: true }]),
          kind("purchase", "Purchase", "🛒", t("Acheter quelque chose sur le serveur", "Buy something on the server"), t("Bonjour {user} ! Merci pour ton achat, le staff arrive pour s'en occuper.", "Hello {user}! Thanks for your purchase, the staff is coming."), [{ label: t("Que veux-tu acheter ?", "What do you want to buy?"), required: true, long: false }, { label: t("Moyen de paiement", "Payment method"), required: true, long: false }]),
        ];
      }
      ts.seeded = true;
      ts.types = ts.types.filter((x) => x && typeof x === "object" && x.id && x.name).map((x) => ({ emoji: "🎫", description: "", message: "", color: "", categoryId: "", prefix: "ticket", max: 1, ping: true, ...x, roles: Array.isArray(x.roles) ? x.roles.filter((r) => typeof r === "string") : [], questions: Array.isArray(x.questions) ? x.questions.filter((q) => q && q.label).slice(0, 5) : [] }));
    }
    db = next;
    syncLadder();
  }
  /* The level roles made by the bot keep their place in the ladder when the ladder's levels change. */
  function syncLadder() {
    const ids = db.setup.levelRoles;
    if (!ids.length) return;
    for (const r of db.cfg.levels.rewards) {
      const k = ids.indexOf(r.roleId);
      if (k >= 0 && LADDER[k]) r.level = LADDER[k][0];
    }
    db.cfg.levels.rewards.sort((a, b) => a.level - b.level);
  }
  function save(now = false) {
    const write = () => {
      saveTimer = null;
      try {
        fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(db));
        fs.renameSync(`${FILE}.tmp`, FILE);
      } catch (error) {
        console.error("⚠️ Tools: could not save tools.json:", error?.message || error);
      }
    };
    if (now) {
      if (saveTimer) clearTimeout(saveTimer);
      return write();
    }
    if (!saveTimer) saveTimer = setTimeout(write, 2000);
  }

  let client = null;
  const reply = (i, content) => i.reply({ content, flags: ephemeral });
  const ok = (text) => `✅ ${text}`;
  const no = (text) => `❌ ${text}`;
  const embed = (color = 0x5865f2) => new EmbedBuilder().setColor(color);

  /* ---------- levels ---------- */
  const need = (level) => 5 * level * level + 50 * level + 100; // xp to go from `level` to `level + 1`
  function levelOf(xp) {
    let level = 0;
    let rest = Math.max(0, xp | 0);
    while (rest >= need(level)) {
      rest -= need(level);
      level++;
    }
    return { level, into: rest, need: need(level) };
  }
  const bar = (part, whole, size = 12) => {
    const filled = Math.max(0, Math.min(size, Math.round((part / whole) * size)));
    return "▰".repeat(filled) + "▱".repeat(size - filled);
  };
  const rankOf = (userId) => {
    const sorted = Object.entries(db.xp).sort((a, b) => b[1] - a[1]);
    const index = sorted.findIndex(([id]) => id === userId);
    return index < 0 ? sorted.length + 1 : index + 1;
  };

  const cooldown = new Map();
  /* why a level role cannot be given ("" = it can) */
  function rewardProblem(guild, roleId) {
    const role = guild?.roles?.cache?.get?.(roleId);
    if (!role) return guild?.roles?.cache?.size ? t("ce rôle a été supprimé", "this role was deleted") : "";
    const me = guild.members?.me;
    if (me?.permissions?.has && !me.permissions.has(P.ManageRoles)) return t("le bot n'a pas la permission « Gérer les rôles »", "the bot lacks Manage Roles");
    if (me?.roles?.highest?.comparePositionTo && me.roles.highest.comparePositionTo(role) <= 0) return t("ce rôle est au-dessus du rôle du bot", "this role is above the bot's role");
    if (role.managed) return t("c'est le rôle d'un bot", "it is a bot's role");
    return "";
  }
  const rewardWarned = new Map(); // role id -> last warning time
  function warnReward(guild, roleId, why) {
    if (Date.now() - (rewardWarned.get(roleId) || 0) < 3_600_000) return;
    rewardWarned.set(roleId, Date.now());
    console.error(`⚠️ Level role ${roleId} not given: ${why}`);
    log(guild, t(`⚠️ Je n'arrive pas à donner le rôle de niveau <@&${roleId}> : **${why}**. Vérifie avec \`/levels rewards\`.`, `⚠️ I cannot give the level role <@&${roleId}>: ${why}.`), 0xf1c40f);
  }
  async function giveRewards(member, level) {
    const cfg = db.cfg.levels;
    const eligible = cfg.rewards.filter((r) => r.level <= level);
    if (!member?.roles || (!eligible.length && cfg.stack)) return;
    const keep = cfg.stack ? eligible.map((r) => r.roleId) : eligible.length ? [eligible[eligible.length - 1].roleId] : [];
    for (const roleId of keep) {
      if (member.roles.cache.has(roleId)) continue;
      const why = rewardProblem(member.guild, roleId);
      if (why) {
        warnReward(member.guild, roleId, why);
        continue;
      }
      await Promise.resolve(member.roles.add(roleId, "level reward")).catch((e) => warnReward(member.guild, roleId, e?.message || "erreur"));
    }
    if (!cfg.stack) {
      for (const r of cfg.rewards) {
        if (!keep.includes(r.roleId) && member.roles.cache.has(r.roleId)) await member.roles.remove(r.roleId, "higher level role").catch(() => {});
      }
    }
  }

  /* The ladder of level roles the bot can create: [level, name, colour]. Always in English. */
  const LADDER = [
    [5, "🌱 Newcomer", 0x95a5a6],
    [10, "⭐ Rookie", 0x3498db],
    [15, "🔥 Active", 0x1abc9c],
    [20, "💠 Regular", 0x2ecc71],
    [25, "⚔️ Veteran", 0x9b59b6],
    [30, "💎 Elite", 0xe91e63],
    [40, "👑 Master", 0xe67e22],
    [50, "🏆 Legend", 0xf1c40f],
  ];

  /* Creates the level roles, remembers them, and connects them to the levels. Returns how many. */
  async function createLevelRoles(guild) {
    if (db.setup.levelRoles.length) return 0;
    let made = 0;
    for (const [level, name, color] of LADDER) {
      const role = await guild.roles.create({ name, color, hoist: false, mentionable: false, reason: "level roles" });
      db.setup.levelRoles.push(role.id);
      db.cfg.levels.rewards = db.cfg.levels.rewards.filter((r) => r.level !== level);
      db.cfg.levels.rewards.push({ level, roleId: role.id });
      made++;
    }
    db.cfg.levels.rewards.sort((a, b) => a.level - b.level);
    save(true);
    return made;
  }

  /* The roles already exist: give them the current names and colours of the ladder. Returns how many changed. */
  async function refreshLevelRoles(guild) {
    let changed = 0;
    for (const [level, name, color] of LADDER) {
      const reward = db.cfg.levels.rewards.find((r) => r.roleId === db.setup.levelRoles[LADDER.findIndex((x) => x[0] === level)]);
      if (!reward) continue;
      const role = await Promise.resolve(guild.roles.fetch?.(reward.roleId)).catch(() => null);
      if (!role || (role.name === name && role.color === color)) continue;
      try {
        await role.edit({ name, color, reason: "level roles updated" });
        changed++;
      } catch {
        /* the role keeps its name */
      }
    }
    return changed;
  }

  /* Deletes only the roles the bot created, and the rewards that pointed to them. Returns how many. */
  async function removeLevelRoles(guild) {
    let removed = 0;
    const ids = new Set(db.setup.levelRoles);
    for (const id of [...db.setup.levelRoles]) {
      const role = await Promise.resolve(guild.roles.fetch?.(id)).catch(() => null);
      if (role) {
        try {
          await role.delete("level roles removed");
          removed++;
        } catch {
          /* the role stays in Discord, forget it anyway */
        }
      }
    }
    db.cfg.levels.rewards = db.cfg.levels.rewards.filter((r) => !ids.has(r.roleId));
    db.setup.levelRoles = [];
    save(true);
    return removed;
  }

  const cardLabel = () => ({ level: t("NIVEAU", "LEVEL"), rank: t("RANG", "RANK"), title: t("CLASSEMENT", "LEADERBOARD"), up: t("NIVEAU SUPÉRIEUR !", "LEVEL UP!"), welcome: t("BIENVENUE", "WELCOME"), to: t("sur", "to"), member: t("MEMBRE", "MEMBER") });

  /* The welcome picture of a member: a still PNG (fast). The animated GIF took seconds to draw on a small host. */
  /* the background pictures of the welcome and goodbye cards: saved once at the card size, read again only when they change */
  const bgCache = new Map();
  function cardBackground(file) {
    if (!file) return null;
    const full = path.join(process.env.DATA_DIR || __dirname, path.basename(file));
    try {
      const stamp = fs.statSync(full).mtimeMs;
      const hit = bgCache.get(full);
      if (hit && hit.stamp === stamp) return hit.img;
      const img = gfx.decodePng(fs.readFileSync(full));
      bgCache.set(full, { stamp, img });
      return img;
    } catch {
      return null;
    }
  }
  /* a picture (PNG bytes) becomes the background: cut to the card size and saved */
  function saveCardBackground(which, png) {
    const img = gfx.decodePng(png);
    if (!img || !img.w || img.w * img.h > 25_000_000) throw new Error("bad picture");
    const name = which === "leave" ? "leave-bg.png" : "welcome-bg.png";
    fs.writeFileSync(path.join(process.env.DATA_DIR || __dirname, name), gfx.coverPng(img, 720, 240));
    db.cfg.welcome[which === "leave" ? "leaveBg" : "bg"] = name;
    save(true);
    return name;
  }
  /* any picture link: a PNG as it is; otherwise Discord's media server turns it into a PNG */
  async function fetchPng(url) {
    const get = async (u) => {
      const res = await fetch(u, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      return buf.length < 12_000_000 && buf.slice(0, 8).toString("hex") === "89504e470d0a1a0a" ? buf : null;
    };
    const direct = await get(url).catch(() => null);
    if (direct) return direct;
    const proxied = String(url).replace("https://cdn.discordapp.com/", "https://media.discordapp.net/");
    return get(`${proxied}${proxied.includes("?") ? "&" : "?"}format=png`).catch(() => null);
  }
  async function welcomeCard(member, animated = false, mode = "join") {
    const w = db.cfg.welcome;
    const leave = mode === "leave";
    const count = member.guild?.memberCount ?? 0;
    const opts = {
      name: member.displayName || member.user?.username || "?",
      server: member.guild?.name || "",
      count,
      avatar: await loadAvatar(member),
      label: cardLabel(),
      bg: cardBackground(leave ? w.leaveBg || w.bg : w.bg),
      accent: w.color || db.cfg.theme.color || "",
      accent2: w.color ? w.color2 || "" : db.cfg.theme.color2 || "",
      titleColor: w.titleColor || db.cfg.theme.titleColor || "",
      textColor: w.textColor || db.cfg.theme.textColor || "",
      confettiOn: w.confetti !== false && db.cfg.theme.confetti !== false,
      sparklesOn: w.sparkles !== false && db.cfg.theme.sparkles !== false,
      title: (leave ? w.leaveTitle || t("AU REVOIR", "GOODBYE") : w.title || "").slice(0, 24),
      sub: leave ? `${t("a quitté", "left")} ${member.guild?.name || ""}` : "",
      pill: leave ? t(`${count} membres`, `${count} members`) : "",
    };
    if (animated) {
      try {
        await new Promise((resolve) => setImmediate(resolve)); // let other events through first: the animation takes about a second
        return picture(leave ? "goodbye.gif" : "welcome.gif", gfx.welcomeAnimated(opts));
      } catch (error) {
        console.error("⚠️ Animated welcome failed, using a still picture:", error?.message || error);
      }
    }
    return picture(leave ? "goodbye.png" : "welcome.png", gfx.welcome(opts));
  }
  const accentNum = () => (/^#[0-9a-f]{6}$/i.test(db.cfg.welcome.color) ? parseInt(db.cfg.welcome.color.slice(1), 16) : null);

  /* The profile picture of a member as a decoded image (null when it cannot be loaded: the card then shows an initial). */
  const avatarCache = new Map();
  async function loadAvatar(who, size = 128) {
    try {
      const url = who?.displayAvatarURL?.({ extension: "png", size, forceStatic: true });
      if (!url || !/^https?:\/\//.test(url) || typeof fetch !== "function") return null;
      if (avatarCache.has(url)) return avatarCache.get(url);
      const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 3_000_000) return null;
      const img = gfx.decodePng(buf);
      if (avatarCache.size >= 200) avatarCache.delete(avatarCache.keys().next().value);
      avatarCache.set(url, img);
      return img;
    } catch {
      return null;
    }
  }
  const picture = (name, buffer) => ({ file: new AttachmentBuilder(buffer, { name }), url: `attachment://${name}` });

  async function announceLevel(member, level, fallbackChannel, from) {
    const cfg = db.cfg.levels;
    let channel = fallbackChannel;
    if (cfg.channelId) {
      const chosen = await Promise.resolve(member.guild?.channels?.fetch?.(cfg.channelId)).catch(() => null);
      if (chosen?.isTextBased?.()) channel = chosen;
    }
    if (!channel?.send) return;
    const name = member.displayName || member.user?.username || "?";
    const card = picture("levelup.png", gfx.levelUp({ name, level, from, label: cardLabel(), avatar: await loadAvatar(member.user || member) }));
    await channel
      .send({
        content: t(`🎉 <@${member.id}> passe **niveau ${level}** !`, `🎉 <@${member.id}> reached **level ${level}**!`),
        embeds: [embed(0x57f287).setImage(card.url)],
        files: [card.file],
        allowedMentions: { users: [member.id] },
      })
      .catch(() => {});
  }

  /* Adds xp to a member (messages and quiz), gives the reward roles and announces a new level. */
  /* Every `xpStep` xp (100 by default) a message is posted in the XP channel. One message even if several steps were passed at once. */
  async function announceXp(member, xpBefore, xpAfter) {
    const cfg = db.cfg.levels;
    const step = Math.max(1, Number(cfg.xpStep) || 100);
    if (!cfg.xpChannelId || Math.floor(xpAfter / step) <= Math.floor(xpBefore / step)) return;
    const channel = await Promise.resolve(member.guild?.channels?.fetch?.(cfg.xpChannelId)).catch(() => null);
    if (!channel?.isTextBased?.() || !channel.send) return;
    const milestone = Math.floor(xpAfter / step) * step;
    const l = levelOf(xpAfter);
    const place = rankOf(member.id);
    const name = member.displayName || member.user?.username || "?";
    const cheers = FR ? ["continue comme ça !", "quelle activité !", "personne ne t'arrête !", "tu montes vite !", "le serveur te remercie !"] : ["keep it up!", "what an activity!", "nobody can stop you!", "you climb fast!", "the server thanks you!"];
    const cheer = cheers[Math.floor(milestone / step) % cheers.length];
    let files = [];
    const e = embed(PALETTE_COLORS[Math.floor(xpAfter / 500) % PALETTE_COLORS.length])
      .setAuthor({ name: t("Nouveau palier d'XP", "New XP step"), iconURL: member.displayAvatarURL?.() || member.user?.displayAvatarURL?.() || undefined })
      .setDescription(`🎉 <@${member.id}> ${t("passe à", "reaches")} **${milestone} XP**, ${cheer}`)
      .setFooter({ text: t(`Prochain palier : ${milestone + step} XP · ${place ? `#${place} du classement` : ""}`, `Next step: ${milestone + step} XP · ${place ? `#${place} on the leaderboard` : ""}`).replace(/ · $/, "") });
    try {
      const card = picture("xp.png", gfx.xpStep({ name, xp: milestone, total: xpAfter, gained: xpAfter - xpBefore, level: l.level, into: l.into, need: l.need, rank: place, next: milestone + step, avatar: await loadAvatar(member.user || member).catch(() => null), label: { step: t("NOUVEAU PALIER", "NEW STEP"), level: t("NIVEAU", "LEVEL"), rank: t("RANG", "RANK"), next: t("Prochain palier :", "Next step:") } }));
      e.setImage(card.url);
      files = [card.file];
    } catch (error) {
      console.error("⚠️ XP card:", error?.message || error);
      e.addFields({ name: t("Niveau", "Level"), value: `**${l.level}**  ·  ${bar(l.into, l.need)}  ·  ${xpAfter} / ${xpAfter - l.into + l.need} XP` });
    }
    await channel.send({ embeds: [e], files, allowedMentions: { users: [member.id] } }).catch(() => {});
  }
  const PALETTE_COLORS = [0x7c4dff, 0x19c7ff, 0xff6a3d, 0x2effa8, 0xff5ccf];

  async function addXp(member, amount, fallbackChannel) {
    const xpBefore = db.xp[member.id] || 0;
    const before = levelOf(xpBefore).level;
    db.xp[member.id] = xpBefore + amount;
    const after = levelOf(db.xp[member.id]).level;
    save();
    await announceXp(member, xpBefore, db.xp[member.id]);
    await giveRewards(member, after);
    if (after > before && db.cfg.levels.announce) await announceLevel(member, after, fallbackChannel, before);
  }

  /* Voice activity: every minute, each person in a voice channel with enough other people (and not deafened) earns xp. */
  let lastVoiceXp = 0;
  async function tickVoiceXp() {
    const cfg = db.cfg.levels;
    if (!ON || !cfg.on || !cfg.voiceOn || !(cfg.voiceXp > 0) || !client?.guilds?.cache) return;
    const now = Date.now();
    if (now - lastVoiceXp < 55_000) return;
    lastVoiceXp = now;
    for (const guild of client.guilds.cache.values()) {
      for (const channel of guild.channels.cache.values()) {
        if (channel.type !== ChannelType.GuildVoice && channel.type !== ChannelType.GuildStageVoice) continue;
        if (channel.id === guild.afkChannelId || cfg.ignored.includes(channel.id)) continue;
        const people = [...(channel.members?.values?.() || [])].filter((m) => !m.user?.bot);
        if (people.length < Math.max(1, cfg.voiceMinPeople)) continue; // alone in a channel earns nothing
        for (const m of people) {
          if (m.voice?.selfDeaf || m.voice?.serverDeaf) continue; // deafened: not really there
          await addXp(m, cfg.voiceXp, null).catch((e) => console.error("⚠️ voice xp:", e?.message || e));
        }
      }
    }
  }

  async function onXp(message) {
    const cfg = db.cfg.levels;
    if (!cfg.on || message.author.bot || !message.guild || !message.member) return;
    if (cfg.ignored.includes(message.channelId)) return;
    const now = Date.now();
    if (now - (cooldown.get(message.author.id) || 0) < 60_000) return;
    cooldown.set(message.author.id, now);
    addCoins(message.author.id, db.cfg.eco.perMessage || 0);
    await addXp(message.member, 15 + Math.floor(Math.random() * 11), message.channel);
  }

  /* ---------- logs ---------- */
  /* The logs channel only receives ticket logs (opened, taken, accepted, closed...). Everything else is ignored. */
  async function log(guild, text, color = 0x747f8d, kind = "") {
    const id = db.cfg.logs.channelId;
    if (!id || kind !== "ticket") return;
    const channel = await Promise.resolve((guild?.channels || client?.channels)?.fetch?.(id)).catch(() => null);
    if (channel?.isTextBased?.()) await channel.send({ embeds: [embed(color).setDescription(String(text).slice(0, 3900)).setTimestamp()], allowedMentions: { parse: [] } }).catch(() => {});
  }

  /* ---------- helpers ---------- */
  const need_perm = (i, flag) => {
    if (i.memberPermissions?.has?.(flag) || i.member?.permissions?.has?.(flag)) return false;
    reply(i, no(t("Tu n'as pas la permission pour ça.", "You do not have the permission for that.")));
    return true;
  };
  const canAct = (i, target) => {
    // the target must be below the moderator and below the bot
    const me = i.guild?.members?.me;
    if (!target) return null;
    if (target.id === i.user.id) return t("Tu ne peux pas faire ça sur toi-même.", "You cannot do that to yourself.");
    if (target.id === i.guild?.ownerId) return t("Impossible sur le propriétaire du serveur.", "Not possible on the server owner.");
    if (me && target.roles?.highest && me.roles.highest.comparePositionTo(target.roles.highest) <= 0) return t("Mon rôle est trop bas pour cette personne.", "My role is too low for this person.");
    if (i.guild?.ownerId !== i.user.id && i.member?.roles?.highest && target.roles?.highest && i.member.roles.highest.comparePositionTo(target.roles.highest) <= 0) return t("Cette personne est au-dessus de toi.", "This person is above you.");
    return null;
  };
  function parseDuration(text) {
    const m = String(text || "").trim().toLowerCase().match(/^(\d+)\s*(s|sec|m|min|h|j|d)?$/);
    if (!m) return 0;
    const n = Number(m[1]);
    const unit = m[2] || "m";
    const mult = { s: 1000, sec: 1000, m: 60_000, min: 60_000, h: 3_600_000, j: 86_400_000, d: 86_400_000 }[unit];
    return n * mult;
  }
  const fmtDuration = (ms) => {
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.round(s / 60)} min`;
    if (s < 86400) return `${Math.round(s / 3600)} h`;
    return `${Math.round(s / 86400)} ${t("j", "d")}`;
  };

  /* ---------- slash commands ---------- */
  const cmd = (name, description) => new SlashCommandBuilder().setName(name).setDescription(description.slice(0, 100));
  const userOpt = (b, required = true, name = "membre", description = "Le membre") => b.addUserOption((o) => o.setName(name).setDescription(description).setRequired(required));
  const strOpt = (b, name, description, required = false, max = 500) => b.addStringOption((o) => o.setName(name).setDescription(description).setRequired(required).setMaxLength(max));

  function commands() {
    if (!ON) return [];
    const D = (flag, b) => b.setDefaultMemberPermissions(flag);
    const INDEX_CHOICES = () => INDEXES.map((x) => ({ name: `${x.emoji} ${x.label}`, value: x.id }));
    const SANCTION = (sub) =>
      sub
        .addStringOption((o) =>
          o.setName("sanction").setDescription(t("La sanction", "The sanction")).setRequired(true).addChoices(
            { name: t("Supprimer seulement", "Delete only"), value: "delete" },
            { name: t("Avertissement (/warn)", "Warning (/warn)"), value: "warn" },
            { name: t("Sourdine (timeout)", "Timeout"), value: "timeout" },
            { name: t("Expulsion (kick)", "Kick"), value: "kick" },
            { name: t("Bannissement (ban)", "Ban"), value: "ban" }
          )
        )
        .addIntegerOption((o) => o.setName("minutes").setDescription(t("Durée de la sourdine en minutes (1-40320)", "Timeout length in minutes (1-40320)")).setMinValue(1).setMaxValue(40320));
    const list = [
      // levels
      userOpt(cmd("rank", t("Affiche ton niveau et ton XP", "Show your level and XP")), false),
      cmd("leaderboard", t("Classement des niveaux du serveur", "Server level leaderboard")),
      D(
        P.ManageGuild,
        cmd("levels", t("Réglages des niveaux", "Level settings"))
          .addSubcommand((s) => s.setName("toggle").setDescription(t("Activer ou couper les niveaux", "Turn levels on or off")))
          .addSubcommand((s) => s.setName("announce").setDescription(t("Activer ou couper l'annonce de niveau", "Turn level-up messages on or off")))
          .addSubcommand((s) =>
            s
              .setName("reward-add")
              .setDescription(t("Donner un rôle à un niveau", "Give a role at a level"))
              .addIntegerOption((o) => o.setName("niveau").setDescription("Niveau").setMinValue(1).setMaxValue(200).setRequired(true))
              .addRoleOption((o) => o.setName("role").setDescription("Rôle").setRequired(true))
          )
          .addSubcommand((s) => s.setName("reward-remove").setDescription(t("Retirer la récompense d'un niveau", "Remove the reward of a level")).addIntegerOption((o) => o.setName("niveau").setDescription("Niveau").setRequired(true)))
          .addSubcommand((s) => s.setName("rewards").setDescription(t("Voir les récompenses", "List the rewards")))
          .addSubcommand((s) => s.setName("rewards-sync").setDescription(t("Redonner les rôles de niveau à tous les membres selon leur niveau", "Give the level roles to every member again")))
          .addSubcommand((s) => s.setName("roles-create").setDescription(t("Créer les rôles de niveau (Nouveau, Sigma, Roi...)", "Create the level roles (Newbie, Sigma, King...)")))
          .addSubcommand((s) => s.setName("roles-delete").setDescription(t("Supprimer les rôles de niveau créés par le bot", "Delete the level roles the bot created")))
          .addSubcommand((s) => s.setName("stack").setDescription(t("Garder tous les rôles de niveau, ou seulement le plus haut", "Keep every level role, or only the highest")))
          .addSubcommand((s) => s.setName("ignore").setDescription(t("Ne pas gagner d'XP dans ce salon (ou l'inverse)", "No XP in this channel (toggle)")))
          .addSubcommand((s) =>
            s
              .setName("channel")
              .setDescription(t("Salon où les passages de niveau s'affichent", "Channel where level-ups are shown"))
              .addChannelOption((o) => o.setName("salon").setDescription(t("Le salon (vide = là où la personne écrit)", "The channel (empty = where the person writes)")).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
          )
          .addSubcommand((s) =>
            s
              .setName("xpchannel")
              .setDescription(t("Salon où un message est posté à chaque palier d'XP (100 par défaut)", "Channel where a message is posted at every XP step (100 by default)"))
              .addChannelOption((o) => o.setName("salon").setDescription(t("Le salon (vide = couper)", "The channel (empty = off)")).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
          )
          .addSubcommand((s) => s.setName("xpstep").setDescription(t("Tous les combien d'XP un message est posté (100 par défaut)", "How many XP between two messages (100 by default)")).addIntegerOption((o) => o.setName("montant").setDescription("10-10000").setMinValue(10).setMaxValue(10000).setRequired(true)))
          .addSubcommand((s) =>
            s
              .setName("voice")
              .setDescription(t("XP gagnés en vocal (reste actif avec d'autres membres)", "XP earned in voice (stay active with other members)"))
              .addBooleanOption((o) => o.setName("actif").setDescription(t("Activer ou couper l'XP en vocal", "Turn voice XP on or off")))
              .addIntegerOption((o) => o.setName("xp").setDescription(t("XP par minute (0-100)", "XP per minute (0-100)")).setMinValue(0).setMaxValue(100))
              .addIntegerOption((o) => o.setName("personnes").setDescription(t("Minimum de personnes dans le vocal (bots exclus)", "Minimum people in the voice channel (bots excluded)")).setMinValue(1).setMaxValue(10))
          )
          .addSubcommand((s) => s.setName("classement").setDescription(t("Poster un classement XP qui se met à jour tout seul", "Post an XP leaderboard that updates by itself")).addChannelOption((o) => o.setName("salon").setDescription(t("Le salon (vide = celui-ci)", "The channel (empty = this one)")).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)))
          .addSubcommand((s) => s.setName("quiz-xp").setDescription(t("XP gagnés avec une bonne réponse au quiz", "XP won with a right quiz answer")).addIntegerOption((o) => o.setName("montant").setDescription("1-500").setMinValue(1).setMaxValue(500).setRequired(true)))
      ),
      D(
        P.ManageGuild,
        cmd("xp", t("Modifier l'XP d'un membre", "Change a member's XP"))
          .addSubcommand((s) => userOpt(s.setName("add").setDescription(t("Ajouter de l'XP", "Add XP")), true).addIntegerOption((o) => o.setName("montant").setDescription("XP").setMinValue(1).setRequired(true)))
          .addSubcommand((s) => userOpt(s.setName("remove").setDescription(t("Retirer de l'XP", "Remove XP")), true).addIntegerOption((o) => o.setName("montant").setDescription("XP").setMinValue(1).setRequired(true)))
          .addSubcommand((s) => userOpt(s.setName("reset").setDescription(t("Remettre à zéro", "Reset to zero")), true))
      ),
      // moderation
      D(P.BanMembers, strOpt(userOpt(cmd("ban", t("Bannir un membre", "Ban a member"))), "raison", t("Raison", "Reason"))),
      D(P.BanMembers, strOpt(cmd("unban", t("Débannir (ID de l'utilisateur)", "Unban (user ID)")), "id", "ID", true, 30)),
      D(P.KickMembers, strOpt(userOpt(cmd("kick", t("Expulser un membre", "Kick a member"))), "raison", t("Raison", "Reason"))),
      D(
        P.ModerateMembers,
        strOpt(userOpt(cmd("timeout", t("Mettre un membre en sourdine", "Time a member out"))).addStringOption((o) => o.setName("duree").setDescription("10m, 2h, 1j").setRequired(true)), "raison", t("Raison", "Reason"))
      ),
      D(P.ModerateMembers, userOpt(cmd("untimeout", t("Retirer la sourdine", "Remove the timeout")))),
      D(P.ModerateMembers, strOpt(userOpt(cmd("warn", t("Avertir un membre", "Warn a member"))), "raison", t("Raison", "Reason"), true)),
      D(P.ModerateMembers, userOpt(cmd("warnings", t("Voir les avertissements d'un membre", "See a member's warnings")))),
      D(P.ModerateMembers, userOpt(cmd("clearwarns", t("Effacer les avertissements d'un membre", "Clear a member's warnings")))),
      D(
        P.ManageChannels,
        cmd("lock", t("Verrouiller un salon : plus personne ne peut écrire", "Lock a channel: nobody can write"))
          .addChannelOption((o) => o.setName("salon").setDescription(t("Le salon (vide = celui-ci)", "The channel (empty = this one)")).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
          .addStringOption((o) => o.setName("duree").setDescription(t("Se rouvre tout seul après : 10m, 2h, 1j", "Opens again after: 10m, 2h, 1d")).setMaxLength(10))
          .addStringOption((o) => o.setName("raison").setDescription(t("Raison", "Reason")).setMaxLength(200))
      ),
      D(P.ManageChannels, cmd("unlock", t("Déverrouiller un salon", "Unlock a channel")).addChannelOption((o) => o.setName("salon").setDescription(t("Le salon (vide = celui-ci)", "The channel (empty = this one)")).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))),
      D(P.ManageMessages, userOpt(cmd("clear", t("Supprimer des messages", "Delete messages")).addIntegerOption((o) => o.setName("nombre").setDescription("1-100").setMinValue(1).setMaxValue(100).setRequired(true)), false, "membre", t("Seulement ce membre", "Only this member"))),
      // welcome and roles
      D(
        P.ManageGuild,
        cmd("welcome", t("Messages de bienvenue et rôle automatique", "Welcome messages and auto role"))
          .addSubcommand((s) => s.setName("channel").setDescription(t("Salon de bienvenue (celui-ci)", "Welcome channel (this one)")))
          .addSubcommand((s) => s.setName("message").setDescription(t("Texte de bienvenue : {user} {server} {count}", "Welcome text: {user} {server} {count}")).addStringOption((o) => o.setName("texte").setDescription("{user} {server} {count}").setRequired(true).setMaxLength(1000)))
          .addSubcommand((s) =>
            s
              .setName("leave")
              .setDescription(t("Au revoir : salon séparé de bienvenue + texte {user} {server}", "Goodbye: channel separate from welcome + text {user} {server}"))
              .addChannelOption((o) => o.setName("salon").setDescription(t("Salon des au revoir (vide = celui-ci)", "Goodbye channel (empty = this one)")).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
              .addStringOption((o) => o.setName("texte").setDescription("{user} {server}").setMaxLength(1000))
          )
          .addSubcommand((s) => s.setName("autorole").setDescription(t("Rôle donné aux nouveaux", "Role given to new members")).addRoleOption((o) => o.setName("role").setDescription("Rôle (vide = aucun)")))
          .addSubcommand((s) => s.setName("off").setDescription(t("Tout couper", "Turn everything off")))
          .addSubcommand((s) => s.setName("test").setDescription(t("Voir le rendu du message de bienvenue ou d'au revoir", "See the welcome or goodbye message")).addStringOption((o) => o.setName("type").setDescription(t("Lequel", "Which one")).addChoices({ name: t("👋 Bienvenue", "👋 Welcome"), value: "bienvenue" }, { name: t("🚪 Au revoir", "🚪 Goodbye"), value: "aurevoir" })))
          .addSubcommand((s) =>
            s
              .setName("fond")
              .setDescription(t("Mettre une image en arrière-plan de la carte de bienvenue / d'au revoir", "Put a picture behind the welcome / goodbye card"))
              .addAttachmentOption((o) => o.setName("image").setDescription(t("L'image (PNG ou JPG)", "The picture (PNG or JPG)")))
              .addStringOption((o) => o.setName("lien").setDescription(t("Ou le lien d'une image", "Or a picture link")).setMaxLength(500))
              .addStringOption((o) => o.setName("pour").setDescription(t("Pour quelle carte (bienvenue par défaut)", "For which card (welcome by default)")).addChoices({ name: t("👋 Bienvenue", "👋 Welcome"), value: "bienvenue" }, { name: t("🚪 Au revoir", "🚪 Goodbye"), value: "aurevoir" }, { name: t("Les deux", "Both"), value: "les2" }))
              .addBooleanOption((o) => o.setName("retirer").setDescription(t("Retirer le fond (le dégradé revient)", "Remove the background (the gradient comes back)")))
          )
          .addSubcommand((s) =>
            s
              .setName("style")
              .setDescription(t("Titre, couleur et images des messages de bienvenue / d'au revoir", "Title, colour and pictures of the welcome / goodbye messages"))
              .addStringOption((o) => o.setName("titre").setDescription(t("Le grand titre de la carte de bienvenue (vide = BIENVENUE)", "The big title of the welcome card (empty = WELCOME)")).setMaxLength(24))
              .addStringOption((o) => o.setName("titre_aurevoir").setDescription(t("Le titre de la carte d'au revoir (vide = AU REVOIR)", "The title of the goodbye card (empty = GOODBYE)")).setMaxLength(24))
              .addStringOption((o) => o.setName("couleur").setDescription(t("Couleur principale, ex : #8f63ff (« défaut » = remettre)", "Main colour, e.g. #8f63ff (\"défaut\" = reset)")).setMaxLength(7))
              .addStringOption((o) => o.setName("couleur2").setDescription(t("2e couleur du dégradé (vide = la même : pas de rose)", "2nd gradient colour (empty = the same: no pink)")).setMaxLength(7))
              .addStringOption((o) => o.setName("couleur_titre").setDescription(t("Couleur du grand titre, ex : #ffffff", "Big title colour, e.g. #ffffff")).setMaxLength(7))
              .addStringOption((o) => o.setName("couleur_texte").setDescription(t("Couleur du pseudo et du texte, ex : #ffffff", "Name and text colour, e.g. #ffffff")).setMaxLength(7))
              .addBooleanOption((o) => o.setName("confettis").setDescription(t("Afficher les confettis", "Show the confetti")))
              .addBooleanOption((o) => o.setName("etoiles").setDescription(t("Afficher les petites étoiles", "Show the little sparkles")))
              .addBooleanOption((o) => o.setName("image").setDescription(t("Mettre une image sous le message de bienvenue", "Put a picture under the welcome message")))
              .addBooleanOption((o) => o.setName("image_aurevoir").setDescription(t("Mettre une image sous le message d'au revoir", "Put a picture under the goodbye message")))
          )
      ),
      D(
        P.ManageRoles,
        (() => {
          let b = cmd("rolepanel", t("Poster un panneau de rôles à boutons", "Post a button role panel")).addStringOption((o) => o.setName("titre").setDescription("Titre").setRequired(true).setMaxLength(100));
          b = b.addRoleOption((o) => o.setName("role1").setDescription("Rôle 1").setRequired(true));
          for (let n = 2; n <= 5; n++) b = b.addRoleOption((o) => o.setName(`role${n}`).setDescription(`Rôle ${n}`));
          return b;
        })()
      ),
      // the colours of every picture
      D(
        P.ManageGuild,
        cmd("theme", t("Les couleurs de toutes les images du bot (XP, niveau, quiz, giveaway…)", "The colours of every picture of the bot (XP, level, quiz, giveaway…)"))
          .addStringOption((o) => o.setName("couleur").setDescription(t("Couleur principale, ex : #8f63ff (« défaut » = couleurs d'origine)", "Main colour, e.g. #8f63ff (\"défaut\" = original colours)")).setMaxLength(7))
          .addStringOption((o) => o.setName("couleur2").setDescription(t("2e couleur des dégradés (vide = la même)", "2nd gradient colour (empty = the same)")).setMaxLength(7))
          .addStringOption((o) => o.setName("couleur_titre").setDescription(t("Couleur des titres et des chiffres (au lieu du doré)", "Titles and numbers colour (instead of gold)")).setMaxLength(7))
          .addStringOption((o) => o.setName("couleur_texte").setDescription(t("Couleur des textes, ex : #ffffff", "Text colour, e.g. #ffffff")).setMaxLength(7))
          .addBooleanOption((o) => o.setName("confettis").setDescription(t("Afficher les confettis", "Show the confetti")))
          .addBooleanOption((o) => o.setName("etoiles").setDescription(t("Afficher les petites étoiles", "Show the little sparkles")))
          .addBooleanOption((o) => o.setName("reset").setDescription(t("Tout remettre comme à l'origine", "Back to the original look")))
      ),
      // backups of the server and of the bot's data
      D(
        P.Administrator,
        cmd("backup", t("Sauvegarder et remettre le serveur et toutes les données du bot", "Back up and restore the server and all the bot's data"))
          .addSubcommand((s) => s.setName("creer").setDescription(t("Faire une sauvegarde maintenant (tu reçois le fichier)", "Make a backup now")).addStringOption((o) => o.setName("nom").setDescription(t("Un nom pour t'y retrouver", "A name")).setMaxLength(60)))
          .addSubcommand((s) => s.setName("liste").setDescription(t("Voir les sauvegardes", "See the backups")))
          .addSubcommand((s) =>
            s
              .setName("charger")
              .setDescription(t("Remettre une sauvegarde (avec confirmation)", "Restore a backup"))
              .addStringOption((o) => o.setName("id").setDescription(t("La sauvegarde (vide = la dernière)", "The backup (empty = the last one)")).setAutocomplete(true))
              .addAttachmentOption((o) => o.setName("fichier").setDescription(t("Ou le fichier azari-backup-….json", "Or the backup file")))
              .addStringOption((o) => o.setName("quoi").setDescription(t("Quoi remettre (tout par défaut)", "What to restore")).addChoices({ name: t("tout", "everything"), value: "tout" }, { name: t("salons et rôles", "channels and roles"), value: "serveur" }, { name: t("données du bot (XP, pièces, réglages)", "bot data"), value: "donnees" }))
          )
          .addSubcommand((s) => s.setName("auto").setDescription(t("Sauvegarde automatique envoyée dans un salon privé", "Automatic backup in a private channel")).addChannelOption((o) => o.setName("salon").setDescription(t("Le salon (privé !)", "The (private) channel")).addChannelTypes(ChannelType.GuildText)).addIntegerOption((o) => o.setName("heures").setDescription(t("Toutes les combien d'heures (0 = couper)", "Every how many hours (0 = off)")).setMinValue(0).setMaxValue(168)))
          .addSubcommand((s) =>
            s
              .setName("membres-panel")
              .setDescription(t("Poster le bouton de vérification : les membres seront rajoutés si le serveur saute", "Post the verification button"))
              .addChannelOption((o) => o.setName("salon").setDescription(t("Où poster (vide = ici)", "Where")).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
              .addRoleOption((o) => o.setName("role").setDescription(t("Rôle donné quand on valide (facultatif)", "Role given when verified")))
              .addStringOption((o) => o.setName("titre").setDescription(t("Titre du message (« - » = par défaut)", "Title")).setMaxLength(200))
              .addStringOption((o) => o.setName("texte").setDescription(t("Texte du message (\\n = à la ligne, « - » = par défaut)", "Text")).setMaxLength(2000))
          )
          .addSubcommand((s) => s.setName("membres-stats").setDescription(t("Combien de membres ont validé la backup", "How many members verified")))
          .addSubcommand((s) => s.setName("membres-ajouter").setDescription(t("Rajouter sur CE serveur tous les membres qui ont validé", "Add every verified member to THIS server")))
          .addSubcommand((s) => s.setName("supprimer").setDescription(t("Supprimer une sauvegarde", "Delete a backup")).addStringOption((o) => o.setName("id").setDescription(t("La sauvegarde", "The backup")).setRequired(true).setAutocomplete(true)))
      ),
      // staff recruitment and the staff ladder
      D(
        P.ManageGuild,
        cmd("recrutement", t("Recrutement staff : postes, questions, conditions, candidatures", "Staff recruitment"))
          .addSubcommand((s) => s.setName("setup").setDescription(t("Créer rôles, catégorie, salons (candidatures, promotions) et le panel", "Make roles, category, channels and the panel")))
          .addSubcommand((s) => s.setName("panel").setDescription(t("Reposter / modifier le panel", "Post / change the panel")).addChannelOption((o) => o.setName("salon").setDescription(t("Où (vide = ici)", "Where")).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)).addStringOption((o) => o.setName("titre").setDescription(t("Titre (« - » = défaut)", "Title")).setMaxLength(200)).addStringOption((o) => o.setName("texte").setDescription(t("Texte (\\n = à la ligne)", "Text")).setMaxLength(2000)).addStringOption((o) => o.setName("image").setDescription(t("Lien d'une image", "Picture link")).setMaxLength(500)))
          .addSubcommand((s) => s.setName("ouvrir").setDescription(t("Ouvrir les candidatures (tout ou un poste)", "Open applications")).addStringOption((o) => o.setName("poste").setDescription(t("Un poste (vide = tout)", "A position (empty = all)")).setAutocomplete(true)))
          .addSubcommand((s) => s.setName("fermer").setDescription(t("Fermer les candidatures (tout ou un poste)", "Close applications")).addStringOption((o) => o.setName("poste").setDescription(t("Un poste (vide = tout)", "A position (empty = all)")).setAutocomplete(true)))
          .addSubcommand((s) => s.setName("poste-ajouter").setDescription(t("Ajouter un poste", "Add a position")).addStringOption((o) => o.setName("nom").setDescription(t("Ex : Développeur", "E.g. Developer")).setRequired(true).setMaxLength(60)).addStringOption((o) => o.setName("emoji").setDescription("Emoji").setMaxLength(40)).addStringOption((o) => o.setName("description").setDescription(t("Une phrase sur le panel", "A line on the panel")).setMaxLength(100)).addRoleOption((o) => o.setName("role").setDescription(t("Le rôle donné si accepté", "The role given when accepted"))))
          .addSubcommand((s) => s.setName("poste-modifier").setDescription(t("Modifier un poste", "Change a position")).addStringOption((o) => o.setName("poste").setDescription(t("Le poste", "The position")).setRequired(true).setAutocomplete(true)).addStringOption((o) => o.setName("nom").setDescription(t("Nouveau nom", "New name")).setMaxLength(60)).addStringOption((o) => o.setName("emoji").setDescription("Emoji").setMaxLength(40)).addStringOption((o) => o.setName("description").setDescription("Description").setMaxLength(100)).addRoleOption((o) => o.setName("role").setDescription(t("Le rôle donné si accepté", "The role given when accepted"))))
          .addSubcommand((s) => s.setName("poste-supprimer").setDescription(t("Supprimer un poste", "Delete a position")).addStringOption((o) => o.setName("poste").setDescription(t("Le poste", "The position")).setRequired(true).setAutocomplete(true)))
          .addSubcommand((s) => s.setName("question").setDescription(t("Les questions d'un poste (5 max)", "A position's questions")).addStringOption((o) => o.setName("poste").setDescription(t("Le poste", "The position")).setRequired(true).setAutocomplete(true)).addStringOption((o) => o.setName("action").setDescription("Action").setRequired(true).addChoices({ name: t("ajouter", "add"), value: "ajouter" }, { name: t("modifier", "change"), value: "modifier" }, { name: t("retirer", "remove"), value: "retirer" }, { name: t("tout vider", "clear"), value: "vider" }, { name: t("questions de base", "default questions"), value: "base" })).addStringOption((o) => o.setName("texte").setDescription(t("La question (100 caractères max)", "The question (100 characters max)")).setMaxLength(100)).addBooleanOption((o) => o.setName("longue").setDescription(t("Grande réponse", "Long answer"))).addBooleanOption((o) => o.setName("obligatoire").setDescription(t("Obligatoire (oui par défaut)", "Required"))).addIntegerOption((o) => o.setName("numero").setDescription(t("Numéro à modifier ou retirer", "Number to change or remove")).setMinValue(1).setMaxValue(5)))
          .addSubcommand((s) => s.setName("conditions").setDescription(t("Conditions pour postuler", "Requirements to apply")).addIntegerOption((o) => o.setName("age_compte").setDescription(t("Âge minimum du compte (jours)", "Minimum account age (days)")).setMinValue(0).setMaxValue(3650)).addIntegerOption((o) => o.setName("jours_serveur").setDescription(t("Jours minimum sur le serveur", "Minimum days on the server")).setMinValue(0).setMaxValue(365)).addIntegerOption((o) => o.setName("niveau").setDescription(t("Niveau XP minimum", "Minimum XP level")).setMinValue(0).setMaxValue(500)).addIntegerOption((o) => o.setName("warns_max").setDescription(t("Avertissements max (-1 = pas de limite)", "Max warnings (-1 = no limit)")).setMinValue(-1).setMaxValue(50)).addIntegerOption((o) => o.setName("delai_jours").setDescription(t("Jours avant de repostuler après une candidature", "Days before applying again")).setMinValue(0).setMaxValue(365)))
          .addSubcommand((s) => s.setName("recruteurs").setDescription(t("Ajouter / retirer un rôle qui juge les candidatures", "Add / remove a recruiter role")).addRoleOption((o) => o.setName("role").setDescription(t("Le rôle", "The role")).setRequired(true)))
          .addSubcommand((s) => s.setName("candidatures").setDescription(t("Voir les candidatures en cours", "See the open applications")))
          .addSubcommand((s) => s.setName("annuler").setDescription(t("Annuler une candidature (le membre peut repostuler)", "Cancel an application")).addIntegerOption((o) => o.setName("numero").setDescription(t("Le numéro (#)", "The number (#)")).setRequired(true).setMinValue(1)))
          .addSubcommand((s) => s.setName("blacklist").setDescription(t("Empêcher / autoriser un membre à postuler", "Block / allow a member from applying")).addUserOption((o) => o.setName("membre").setDescription(t("Le membre", "The member")).setRequired(true)))
      ),
      cmd("staff", t("L'équipe : promouvoir, rétrograder, retirer, voir le staff", "The team: promote, demote, remove, see the staff"))
        .addSubcommand((s) => s.setName("liste").setDescription(t("Voir l'équipe par rang", "See the team by rank")))
        .addSubcommand((s) => s.setName("promouvoir").setDescription(t("Monter un membre au rang suivant (ou au rang choisi)", "Promote a member")).addUserOption((o) => o.setName("membre").setDescription(t("Le membre", "The member")).setRequired(true)).addRoleOption((o) => o.setName("rang").setDescription(t("Le rang (vide = le suivant)", "The rank (empty = the next one)"))).addStringOption((o) => o.setName("raison").setDescription(t("Raison (affichée)", "Reason (shown)")).setMaxLength(300)))
        .addSubcommand((s) => s.setName("retrograder").setDescription(t("Descendre un membre d'un rang", "Demote a member")).addUserOption((o) => o.setName("membre").setDescription(t("Le membre", "The member")).setRequired(true)).addRoleOption((o) => o.setName("rang").setDescription(t("Le rang (vide = celui d'en dessous)", "The rank (empty = the one below)"))).addStringOption((o) => o.setName("raison").setDescription(t("Raison", "Reason")).setMaxLength(300)))
        .addSubcommand((s) => s.setName("virer").setDescription(t("Retirer un membre du staff (tous les rôles staff)", "Remove a member from the staff")).addUserOption((o) => o.setName("membre").setDescription(t("Le membre", "The member")).setRequired(true)).addStringOption((o) => o.setName("raison").setDescription(t("Raison (gardée dans l'historique)", "Reason (kept in the history)")).setMaxLength(300)).addBooleanOption((o) => o.setName("annoncer").setDescription(t("L'annoncer dans les promotions (oui par défaut)", "Announce it"))))
        .addSubcommand((s) => s.setName("historique").setDescription(t("L'historique staff d'un membre", "A member's staff history")).addUserOption((o) => o.setName("membre").setDescription(t("Le membre", "The member")).setRequired(true)))
        .addSubcommand((s) => s.setName("rangs").setDescription(t("Voir l'ordre des rangs", "See the rank order")))
        .addSubcommand((s) => s.setName("rang-ajouter").setDescription(t("Ajouter un rôle aux rangs du staff (admin)", "Add a role to the staff ranks")).addRoleOption((o) => o.setName("role").setDescription(t("Le rôle", "The role")).setRequired(true)).addIntegerOption((o) => o.setName("position").setDescription(t("Sa place (1 = le plus bas, vide = tout en haut)", "Its place (1 = lowest)")).setMinValue(1).setMaxValue(25)))
        .addSubcommand((s) => s.setName("rang-retirer").setDescription(t("Retirer un rôle des rangs (admin)", "Remove a role from the ranks")).addRoleOption((o) => o.setName("role").setDescription(t("Le rôle", "The role")).setRequired(true))),
      // profile pictures and banners by theme and colour
      D(
        P.ManageGuild,
        cmd("pfp", t("Poster le panel : une PFP + une bannière par thème et couleur", "Post the panel: a PFP + a banner by theme and colour"))
          .addChannelOption((o) => o.setName("salon").setDescription(t("Où (vide = ici)", "Where")).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
          .addStringOption((o) => o.setName("titre").setDescription(t("Titre (« - » = défaut)", "Title")).setMaxLength(200))
          .addStringOption((o) => o.setName("texte").setDescription(t("Texte (\\n = à la ligne)", "Text")).setMaxLength(1500))
          .addStringOption((o) => o.setName("image").setDescription(t("Lien d'une image", "Picture link")).setMaxLength(500))
      ),
      // the server's own ticket system, set up from A to Z
      D(
        P.ManageMessages,
        cmd("ticket", t("Ton système de tickets : types, questions, staff, panel, tout se règle", "Your ticket system: types, questions, staff, panel, everything is yours"))
          .addSubcommand((s) => s.setName("creer").setDescription(t("Créer un type de ticket (ex : Support, Partenariat, Signalement)", "Make a kind of ticket")).addStringOption((o) => o.setName("nom").setDescription(t("Le nom du type, ex : Support", "The name, e.g. Support")).setRequired(true).setMaxLength(80)).addStringOption((o) => o.setName("emoji").setDescription(t("L'emoji du bouton, ex : 🛠️", "The button emoji")).setMaxLength(40)).addStringOption((o) => o.setName("description").setDescription(t("Une phrase affichée sur le panel", "A line shown on the panel")).setMaxLength(100)))
          .addSubcommand((s) =>
            s
              .setName("modifier")
              .setDescription(t("Changer un type : nom, emoji, message, couleur, catégorie, limite…", "Change a kind: name, emoji, message, colour, category, limit…"))
              .addStringOption((o) => o.setName("type").setDescription(t("Le type de ticket", "The kind of ticket")).setRequired(true).setAutocomplete(true))
              .addStringOption((o) => o.setName("nom").setDescription(t("Nouveau nom", "New name")).setMaxLength(80))
              .addStringOption((o) => o.setName("emoji").setDescription(t("Nouvel emoji", "New emoji")).setMaxLength(40))
              .addStringOption((o) => o.setName("description").setDescription(t("La phrase du panel", "The panel line")).setMaxLength(100))
              .addStringOption((o) => o.setName("message").setDescription(t("Le message dans le ticket ({user} {server} {type}, \\n = à la ligne)", "The message in the ticket ({user} {server} {type})")).setMaxLength(2000))
              .addStringOption((o) => o.setName("couleur").setDescription(t("Couleur, ex : #8f63ff", "Colour, e.g. #8f63ff")).setMaxLength(7))
              .addChannelOption((o) => o.setName("categorie").setDescription(t("La catégorie où les tickets s'ouvrent", "The category where tickets open")).addChannelTypes(ChannelType.GuildCategory))
              .addStringOption((o) => o.setName("prefixe").setDescription(t("Début du nom des salons, ex : support", "Start of the channel names")).setMaxLength(20))
              .addIntegerOption((o) => o.setName("limite").setDescription(t("Tickets ouverts max par membre (0 = sans limite)", "Max open tickets per member (0 = no limit)")).setMinValue(0).setMaxValue(10))
              .addBooleanOption((o) => o.setName("ping_staff").setDescription(t("Mentionner le staff à l'ouverture", "Mention the staff on opening")))
          )
          .addSubcommand((s) =>
            s
              .setName("question")
              .setDescription(t("Les questions posées avant l'ouverture (5 max)", "The questions asked before opening (5 max)"))
              .addStringOption((o) => o.setName("type").setDescription(t("Le type de ticket", "The kind of ticket")).setRequired(true).setAutocomplete(true))
              .addStringOption((o) => o.setName("action").setDescription(t("Ajouter, retirer ou tout vider", "Add, remove or clear")).setRequired(true).addChoices({ name: t("ajouter", "add"), value: "ajouter" }, { name: t("retirer", "remove"), value: "retirer" }, { name: t("tout vider", "clear"), value: "vider" }))
              .addStringOption((o) => o.setName("texte").setDescription(t("La question, ex : Quel est ton problème ? (100 max)", "The question")).setMaxLength(100))
              .addBooleanOption((o) => o.setName("obligatoire").setDescription(t("Réponse obligatoire (oui par défaut)", "Answer required (yes by default)")))
              .addBooleanOption((o) => o.setName("longue").setDescription(t("Grande zone de texte", "Big text box")))
              .addIntegerOption((o) => o.setName("numero").setDescription(t("Le numéro de la question à retirer", "The number of the question to remove")).setMinValue(1).setMaxValue(5))
          )
          .addSubcommand((s) => s.setName("staff").setDescription(t("Ajouter ou retirer un rôle staff d'un type", "Add or remove a staff role of a kind")).addStringOption((o) => o.setName("type").setDescription(t("Le type de ticket", "The kind of ticket")).setRequired(true).setAutocomplete(true)).addRoleOption((o) => o.setName("role").setDescription(t("Le rôle (re-cliquer = retirer)", "The role (again = remove)")).setRequired(true)))
          .addSubcommand((s) =>
            s
              .setName("panel")
              .setDescription(t("Régler et poster le panel d'ouverture", "Set up and post the opening panel"))
              .addChannelOption((o) => o.setName("salon").setDescription(t("Où poster (vide = ici)", "Where to post (empty = here)")).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
              .addStringOption((o) => o.setName("titre").setDescription(t("Titre du panel (« défaut » = remettre)", "Panel title")).setMaxLength(256))
              .addStringOption((o) => o.setName("texte").setDescription(t("Texte du panel", "Panel text")).setMaxLength(2000))
              .addStringOption((o) => o.setName("image").setDescription(t("Lien d'une image (« aucune » = retirer)", "Picture link")).setMaxLength(500))
              .addStringOption((o) => o.setName("couleur").setDescription(t("Couleur, ex : #8f63ff", "Colour")).setMaxLength(7))
              .addStringOption((o) => o.setName("style").setDescription(t("Boutons ou menu déroulant", "Buttons or drop-down")).addChoices({ name: t("boutons", "buttons"), value: "buttons" }, { name: t("menu déroulant", "drop-down"), value: "menu" }))
              .addBooleanOption((o) => o.setName("poster").setDescription(t("Poster le panel (non = juste enregistrer)", "Post the panel (no = just save)")))
          )
          .addSubcommand((s) => s.setName("supprimer").setDescription(t("Supprimer un type de ticket", "Delete a kind of ticket")).addStringOption((o) => o.setName("type").setDescription(t("Le type de ticket", "The kind of ticket")).setRequired(true).setAutocomplete(true)))
          .addSubcommand((s) => s.setName("liste").setDescription(t("Voir tes types de tickets", "See your kinds of tickets")))
          .addSubcommand((s) => s.setName("ajouter").setDescription(t("Ajouter un membre à ce ticket", "Add a member to this ticket")).addUserOption((o) => o.setName("membre").setDescription(t("Le membre", "The member")).setRequired(true)))
          .addSubcommand((s) => s.setName("retirer-membre").setDescription(t("Retirer un membre de ce ticket", "Remove a member from this ticket")).addUserOption((o) => o.setName("membre").setDescription(t("Le membre", "The member")).setRequired(true)))
      ),
      // the backgrounds of the pictures
      D(
        P.ManageGuild,
        cmd("fonds", t("Mettre tes propres images en fond des cartes (XP, niveau, quiz, giveaway, bienvenue…)", "Put your own pictures behind the cards (XP, level, quiz, giveaway, welcome…)"))
          .addSubcommand((s) =>
            s
              .setName("mettre")
              .setDescription(t("Mettre une image en fond d'un type de carte", "Put a picture behind a kind of card"))
              .addStringOption((o) => o.setName("type").setDescription(t("Quelle carte (vide = toutes)", "Which card (empty = all)")).addChoices(...BG_KINDS.map(([value, name]) => ({ name, value }))))
              .addAttachmentOption((o) => o.setName("image").setDescription(t("L'image (PNG ou JPG)", "The picture (PNG or JPG)")))
              .addStringOption((o) => o.setName("lien").setDescription(t("Ou le lien d'une image", "Or a picture link")).setMaxLength(500))
          )
          .addSubcommand((s) => s.setName("retirer").setDescription(t("Retirer un fond (le dégradé revient)", "Remove a background (the gradient comes back)")).addStringOption((o) => o.setName("type").setDescription(t("Quelle carte", "Which card")).setRequired(true).addChoices(...BG_KINDS.map(([value, name]) => ({ name, value })))))
          .addSubcommand((s) => s.setName("apercu").setDescription(t("Voir le rendu d'une carte", "See how a card looks")).addStringOption((o) => o.setName("type").setDescription(t("Quelle carte", "Which card")).setRequired(true).addChoices(...BG_KINDS.map(([value, name]) => ({ name, value })))))
          .addSubcommand((s) => s.setName("voir").setDescription(t("Voir quelles cartes ont un fond", "See which cards have a background")))
      ),
      // moving server: save, delete and put back every channel
      D(
        P.Administrator,
        cmd("salons", t("Sauvegarder, supprimer ou remettre tous les salons (changement de serveur)", "Save, delete or put back every channel (moving server)"))
          .addSubcommand((s) => s.setName("enlever").setDescription(t("Sauvegarder puis supprimer TOUS les salons (avec confirmation)", "Save then delete EVERY channel (with confirmation)")))
          .addSubcommand((s) => s.setName("enlever-roles").setDescription(t("Sauvegarder puis supprimer TOUS les rôles (avec confirmation)", "Save then delete EVERY role (with confirmation)")))
          .addSubcommand((s) => s.setName("remettre").setDescription(t("Recréer salons et rôles de la sauvegarde et redonner les rôles aux membres", "Make the channels and roles of the backup again and give the roles back")))
          .addSubcommand((s) => s.setName("sauvegarder").setDescription(t("Sauvegarder les salons et rôles sans rien supprimer", "Save the channels and roles without deleting anything")))
          .addSubcommand((s) => s.setName("voir").setDescription(t("Voir ce qu'il y a dans la sauvegarde", "See what is in the backup")))
      ),
      // ping roles: made by the bot, with a panel
      D(
        P.ManageRoles,
        cmd("pingroles", t("Rôles de notification (annonces, giveaways…) et leur panel", "Notification roles (announcements, giveaways…) and their panel"))
          .addSubcommand((s) => s.setName("panel").setDescription(t("Créer les rôles qui manquent et poster le panel", "Make the missing roles and post the panel")).addChannelOption((o) => o.setName("salon").setDescription(t("Le salon (vide = celui-ci)", "The channel (empty = this one)")).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)))
          .addSubcommand((s) => s.setName("roles").setDescription(t("Créer seulement les rôles de ping", "Only make the ping roles")))
          .addSubcommand((s) => s.setName("retirer").setDescription(t("Enlever un ping du panel (les panels postés sont mis à jour)", "Take a ping out of the panel (posted panels are updated)")).addStringOption((o) => o.setName("ping").setDescription(t("Le ping", "The ping")).setRequired(true).addChoices(...PINGS.map((p) => ({ name: `${p.emoji} ${p.name}`, value: p.id })))))
          .addSubcommand((s) => s.setName("remettre").setDescription(t("Remettre un ping dans le panel", "Put a ping back in the panel")).addStringOption((o) => o.setName("ping").setDescription(t("Le ping", "The ping")).setRequired(true).addChoices(...PINGS.map((p) => ({ name: `${p.emoji} ${p.name}`, value: p.id })))))
          .addSubcommand((s) => s.setName("voir").setDescription(t("Voir les pings du panel et leurs rôles", "See the panel's pings and their roles")))
          .addSubcommand((s) => s.setName("supprimer").setDescription(t("Supprimer les rôles de ping créés par le bot", "Delete the ping roles made by the bot")))
      ),
      // fun and utilities
      (() => {
        let b = cmd("poll", t("Créer un sondage", "Create a poll")).addStringOption((o) => o.setName("question").setDescription("Question").setRequired(true).setMaxLength(200));
        for (let n = 1; n <= 5; n++) b = b.addStringOption((o) => o.setName(`choix${n}`).setDescription(`Choix ${n}`).setRequired(n <= 2).setMaxLength(60));
        return b;
      })(),
      D(
        P.ManageGuild,
        cmd("giveaway", t("Concours", "Giveaways"))
          .addSubcommand((s) =>
            s
              .setName("start")
              .setDescription(t("Lancer un concours", "Start a giveaway"))
              .addStringOption((o) => o.setName("lot").setDescription(t("Le lot", "The prize")).setRequired(true).setMaxLength(100))
              .addStringOption((o) => o.setName("duree").setDescription("10m, 2h, 1j").setRequired(true))
              .addIntegerOption((o) => o.setName("gagnants").setDescription("1-10").setMinValue(1).setMaxValue(10))
          )
          .addSubcommand((s) => s.setName("end").setDescription(t("Terminer maintenant", "End now")).addStringOption((o) => o.setName("message_id").setDescription(t("ID du message du concours", "Giveaway message ID")).setRequired(true)))
          .addSubcommand((s) => s.setName("reroll").setDescription(t("Retirer au sort", "Draw again")).addStringOption((o) => o.setName("message_id").setDescription(t("ID du message du concours", "Giveaway message ID")).setRequired(true)))
      ),
      D(
        P.ManageGuild,
        cmd("vouchadmin", t("Gérer les vouches : salon, retirer, reset (staff)", "Manage vouches: channel, remove, reset (staff)"))
          .addSubcommand((s) => s.setName("role").setDescription(t("Ajouter / retirer un rôle qui peut recevoir des vouches", "Add / remove a role that can receive vouches")).addRoleOption((o) => o.setName("role").setDescription(t("Le rôle", "The role")).setRequired(true)))
          .addSubcommand((s) => s.setName("roles").setDescription(t("Voir les rôles qui peuvent recevoir des vouches", "See the roles that can receive vouches")))
          .addSubcommand((s) => s.setName("salon").setDescription(t("Salon où les vouches sont postés (admin)", "Channel where vouches are posted (admin)")).addChannelOption((o) => o.setName("salon").setDescription(t("Le salon (vide = celui-ci)", "The channel (empty = this one)")).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)))
          .addSubcommand((s) =>
            s
              .setName("panel")
              .setDescription(t("Poster le classement des vouches (mis à jour en direct)", "Post the vouch ranking (live updates)"))
              .addChannelOption((o) => o.setName("salon").setDescription(t("Le salon (vide = celui-ci)", "The channel (empty = this one)")).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
          )
          .addSubcommand((s) => s.setName("retirer").setDescription(t("Retirer un vouch (staff)", "Remove a vouch (staff)")).addIntegerOption((o) => o.setName("numero").setDescription(t("Le numéro du vouch (#)", "The vouch number (#)")).setRequired(true).setMinValue(1)))
          .addSubcommand((s) => s.setName("reset").setDescription(t("Effacer tous les vouches d'un membre (staff)", "Clear all of a member's vouches (staff)")).addUserOption((o) => o.setName("membre").setDescription(t("Le membre", "The member")).setRequired(true)))
      ),
      strOpt(cmd("suggest", t("Proposer une idée", "Suggest an idea")), "idee", t("Ton idée", "Your idea"), true, 900),
      cmd("vouch", MM_ON ? t("Laisser un vouch (avis) à un middleman après un trade", "Leave a vouch (review) for a middleman after a trade") : t("Laisser un vouch (avis) après un achat ou un service", "Leave a vouch (review) after a purchase or a service"))
        .addUserOption((o) => o.setName("membre").setDescription(MM_ON ? t("Le middleman que tu vouch", "The middleman you vouch for") : t("Le membre que tu vouch (vendeur, staff…)", "The member you vouch for")).setRequired(true))
        .addIntegerOption((o) => o.setName("note").setDescription(t("Ta note de 1 à 5 étoiles", "Your rating, 1 to 5 stars")).setRequired(true).addChoices(...[5, 4, 3, 2, 1].map((n) => ({ name: `${"⭐".repeat(n)} (${n}/5)`, value: n }))))
        .addStringOption((o) => o.setName("objet").setDescription(MM_ON ? t("Ce qui a été trade, ou le service (ex : Middleman, Graphisme, Échange…)", "What was traded, or the service (e.g. Middleman, Design, Exchange…)") : t("Ce que tu as acheté, ou le service (ex : Compte, Graphisme…)", "What you bought, or the service (e.g. Account, Design…)")).setRequired(true).setMinLength(2).setMaxLength(100))
        .addStringOption((o) => o.setName("commentaire").setDescription(t("Ce qui s'est passé (ex : rapide et fiable)", "What happened (e.g. fast and reliable)")).setRequired(true).setMinLength(3).setMaxLength(500)),

      cmd("vouches", t("Voir les vouches d'un membre ou le top vouches", "See a member's vouches or the top vouches"))
        .addSubcommand((s) => s.setName("voir").setDescription(t("Les vouches d'un membre", "A member's vouches")).addUserOption((o) => o.setName("membre").setDescription(t("Le membre (vide = toi)", "The member (empty = you)"))))
        .addSubcommand((s) => s.setName("top").setDescription(t("Le classement des vouches", "The vouch ranking"))),
      D(P.ManageGuild, cmd("suggestions", t("Salon des suggestions (celui-ci)", "Suggestions channel (this one)"))),
      strOpt(cmd("8ball", t("Boule magique, ou sans question : un quiz à image qui rapporte de l'XP", "Magic 8-ball, or with no question: a picture quiz that wins XP")), "question", t("Ta question (vide = lancer un quiz)", "Your question (empty = start a quiz)"), false, 200),
      D(
        P.ManageGuild,
        cmd("autoquiz", t("Un quiz automatique toutes les X minutes", "An automatic quiz every X minutes"))
          .addSubcommand((s) =>
            s
              .setName("start")
              .setDescription(t("Lancer le quiz automatique (30 min par défaut)", "Start the automatic quiz (30 min by default)"))
              .addChannelOption((o) => o.setName("salon").setDescription(t("Le salon (vide = celui-ci)", "The channel (empty = this one)")).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
              .addIntegerOption((o) => o.setName("minutes").setDescription(t("Toutes les X minutes (5-1440)", "Every X minutes (5-1440)")).setMinValue(5).setMaxValue(1440))
          )
          .addSubcommand((s) => s.setName("stop").setDescription(t("Arrêter le quiz automatique", "Stop the automatic quiz")))
          .addSubcommand((s) => s.setName("status").setDescription(t("Voir l'état", "See the status")))
      ),
      cmd("quiz", t("Quiz à image : la première bonne réponse gagne de l'XP", "Picture quiz: the first right answer wins XP")).addStringOption((o) =>
        o.setName("type").setDescription(t("Type de question", "Question type")).addChoices({ name: t("Drapeau", "Flag"), value: "flag" }, { name: t("Calcul", "Math"), value: "math" }, { name: t("Mot mélangé", "Scrambled word"), value: "word" })
      ),
      cmd("coinflip", t("Pile ou face", "Flip a coin")),
      cmd("dice", t("Lance un dé (1-100 faces)", "Roll a die")).addIntegerOption((o) => o.setName("faces").setDescription("6").setMinValue(2).setMaxValue(100)),
      userOpt(cmd("avatar", t("Affiche l'avatar", "Show the avatar")), false),
      userOpt(cmd("userinfo", t("Infos sur un membre", "Member info")), false),
      cmd("serverinfo", t("Infos sur le serveur", "Server info")),
      cmd("ping", t("Latence du bot", "Bot latency")),
      // casino: an access role, its channels, games with the server's coins
      (() => {
        const mise = (o) => o.setName("mise").setDescription(t("Combien de pièces tu mises", "How many coins you bet")).setRequired(true).setMinValue(1);
        return cmd("casino", t("Casino avec les pièces du serveur : accès, jeux, panel", "Casino with the server's coins"))
          .addSubcommand((s) => s.setName("slots").setDescription(t("🎰 Machine à sous", "🎰 Slots")).addIntegerOption(mise))
          .addSubcommand((s) => s.setName("pileouface").setDescription(t("🪙 Pile ou face (×2)", "🪙 Heads or tails")).addIntegerOption(mise).addStringOption((o) => o.setName("choix").setDescription(t("Pile ou face", "Heads or tails")).setRequired(true).addChoices({ name: "pile", value: "pile" }, { name: "face", value: "face" })))
          .addSubcommand((s) => s.setName("des").setDescription(t("🎲 Dés contre le casino (×2)", "🎲 Dice against the casino")).addIntegerOption(mise))
          .addSubcommand((s) => s.setName("roulette").setDescription(t("🎡 Roulette (couleur ×2, numéro ×36)", "🎡 Roulette")).addIntegerOption(mise).addStringOption((o) => o.setName("pari").setDescription(t("Sur quoi tu paries", "Your bet")).setRequired(true).addChoices({ name: t("🔴 rouge", "🔴 red"), value: "rouge" }, { name: t("⚫ noir", "⚫ black"), value: "noir" }, { name: t("pair", "even"), value: "pair" }, { name: t("impair", "odd"), value: "impair" }, { name: t("un numéro (×36)", "a number (×36)"), value: "numero" })).addIntegerOption((o) => o.setName("numero").setDescription(t("Le numéro (0 à 36) si tu paries sur un numéro", "The number")).setMinValue(0).setMaxValue(36)))
          .addSubcommand((s) => s.setName("blackjack").setDescription(t("🃏 Blackjack contre le casino (×2, blackjack ×2,5)", "🃏 Blackjack")).addIntegerOption(mise))
          .addSubcommand((s) => s.setName("mines").setDescription(t("💣 Ouvre des cases sans tomber sur une mine, encaisse quand tu veux", "💣 Mines")).addIntegerOption(mise).addIntegerOption((o) => o.setName("mines").setDescription(t("Nombre de mines (3 par défaut : plus = plus risqué, plus de gain)", "Number of mines")).setMinValue(1).setMaxValue(15)))
          .addSubcommand((s) => s.setName("plusoumoins").setDescription(t("🔼🔽 La prochaine carte est plus haute ou plus basse ? Enchaîne et encaisse", "🔼🔽 Higher or lower")).addIntegerOption(mise))
          .addSubcommand((s) => s.setName("roue").setDescription(t("🎡 Roue de la fortune (jusqu'à ×5)", "🎡 Wheel of fortune")).addIntegerOption(mise))
          .addSubcommand((s) => s.setName("duel").setDescription(t("⚔️ Défie un membre à pile ou face : le gagnant prend tout", "⚔️ Duel a member")).addUserOption((o) => o.setName("adversaire").setDescription(t("Le membre défié", "The member")).setRequired(true)).addIntegerOption(mise))
          .addSubcommand((s) => s.setName("setup").setDescription(t("Créer le rôle, la catégorie, les salons et poster le panel", "Make the role, category, channels and post the panel")).addChannelOption((o) => o.setName("salon").setDescription(t("Où poster le panel (vide = ici)", "Where to post the panel")).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)))
          .addSubcommand((s) => s.setName("panel").setDescription(t("Reposter le panel d'accès", "Post the access panel again")).addChannelOption((o) => o.setName("salon").setDescription(t("Où (vide = ici)", "Where")).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)))
          .addSubcommand((s) => s.setName("reglages").setDescription(t("Mise minimum et maximum", "Minimum and maximum bet")).addIntegerOption((o) => o.setName("mise_min").setDescription(t("Mise minimum", "Minimum bet")).setMinValue(1)).addIntegerOption((o) => o.setName("mise_max").setDescription(t("Mise maximum", "Maximum bet")).setMinValue(1)));
      })(),
      cmd("help", t("Liste des commandes", "Command list")),
      // music: everyone in the voice channel controls it
      cmd("musique", t("Musique dans le vocal : fichiers et liens audio", "Music in the voice channel: audio files and links"))
        .addSubcommand((s) => s.setName("jouer").setDescription(t("Jouer un son : lien direct (mp3…) ou fichier", "Play a sound: direct link (mp3…) or file")).addStringOption((o) => o.setName("lien").setDescription(t("Lien direct vers un fichier audio", "Direct link to an audio file")).setMaxLength(500)).addAttachmentOption((o) => o.setName("fichier").setDescription(t("Un fichier audio (mp3, ogg, wav, m4a…)", "An audio file"))))
        .addSubcommand((s) => s.setName("pause").setDescription(t("Pause / reprendre", "Pause / resume")))
        .addSubcommand((s) => s.setName("passer").setDescription(t("Passer au titre suivant", "Skip to the next track")))
        .addSubcommand((s) => s.setName("stop").setDescription(t("Arrêter et faire partir le bot", "Stop and make the bot leave")))
        .addSubcommand((s) => s.setName("file").setDescription(t("Voir la file d'attente", "See the queue")))
        .addSubcommand((s) => s.setName("boucle").setDescription(t("Répéter le titre en cours", "Loop the current track")))
        .addSubcommand((s) => s.setName("melanger").setDescription(t("Mélanger la file", "Shuffle the queue")))
        .addSubcommand((s) => s.setName("volume").setDescription(t("Changer le volume", "Change the volume")).addIntegerOption((o) => o.setName("niveau").setDescription("5 - 150 %").setRequired(true).setMinValue(5).setMaxValue(150)))
        .addSubcommand((s) => s.setName("panel").setDescription(t("Afficher le panel de boutons", "Show the button panel"))),
      // application tickets
      D(
        P.ManageGuild,
        cmd("ticketpanel", t("Poster un panneau de tickets (candidature middleman, accès VIP, récompense)", "Post a ticket panel (middleman application, VIP access, reward)")).addStringOption((o) =>
          o.setName("type").setDescription(t("Quel panneau", "Which panel")).setRequired(true).addChoices({ name: t("Devenir middleman", "Become a middleman"), value: "middleman" }, { name: t("Accès aux salons VIP (VIP / Shop VIP)", "VIP channel access (VIP / VIP Shop)"), value: "access" }, { name: t("Réclamer une récompense avec son XP", "Claim a reward with XP"), value: "claim" })
        )
      ),
      D(
        P.ManageGuild,
        cmd("apps", t("Réglages des tickets de candidature et d'accès", "Settings of the application and access tickets"))
          .addSubcommand((s) => s.setName("staff").setDescription(t("Le rôle qui voit et traite ces tickets", "The role that sees and handles these tickets")).addRoleOption((o) => o.setName("role").setDescription(t("Le rôle (vide = aucun)", "The role (empty = none)"))))
          .addSubcommand((s) => s.setName("mmrole").setDescription(t("Le rôle donné quand une candidature middleman est acceptée", "The role given when a middleman application is accepted")).addRoleOption((o) => o.setName("role").setDescription(t("Le rôle (vide = aucun)", "The role (empty = none)"))))
          .addSubcommand((s) => s.setName("category").setDescription(t("La catégorie où ces tickets sont créés", "The category where these tickets are created")).addChannelOption((o) => o.setName("categorie").setDescription(t("La catégorie (vide = aucune)", "The category (empty = none)")).addChannelTypes(ChannelType.GuildCategory)))
          .addSubcommand((s) =>
            s
              .setName("access")
              .setDescription(t("Changer le rôle donné (et le salon affiché) pour une demande d'accès", "Change the role given (and the channel shown) for an access request"))
              .addStringOption((o) => o.setName("type").setDescription(t("Quelle demande", "Which request")).setRequired(true).addChoices({ name: "VIP", value: "trade" }, { name: "Shop VIP", value: "shop" }))
              .addRoleOption((o) => o.setName("role").setDescription(t("Le rôle donné quand c'est accepté", "The role given when accepted")))
              .addChannelOption((o) => o.setName("salon").setDescription(t("Le salon que ce rôle ouvre (affiché dans le ticket)", "The channel this role opens (shown in the ticket)")))
          )
          .addSubcommand((s) =>
            s
              .setName("revoke")
              .setDescription(t("Retirer l'accès d'un membre à un salon VIP", "Take a member's access to a VIP channel away"))
              .addUserOption((o) => o.setName("membre").setDescription(t("Le membre", "The member")).setRequired(true))
              .addStringOption((o) => o.setName("type").setDescription(t("Quel salon", "Which channel")).setRequired(true).addChoices({ name: "VIP", value: "trade" }, { name: "Shop VIP", value: "shop" }))
          )
          .addSubcommand((s) =>
            s
              .setName("claim")
              .setDescription(t("Réglages de la réclamation (XP nécessaires et récompense)", "Claim settings (XP needed and reward)"))
              .addIntegerOption((o) => o.setName("xp").setDescription(t("XP nécessaires", "XP needed")).setMinValue(1).setMaxValue(10000000))
              .addStringOption((o) => o.setName("recompense").setDescription(t("Nom de la récompense", "Name of the reward")).setMaxLength(40))
          )
          .addSubcommand((s) => s.setName("claimreset").setDescription(t("Permettre à un membre de réclamer à nouveau", "Let a member claim again")).addUserOption((o) => o.setName("membre").setDescription(t("Le membre", "The member")).setRequired(true)))
          .addSubcommand((s) => s.setName("status").setDescription(t("Voir les réglages", "See the settings")))
      ),
      // voice channels
      D(
        P.ManageChannels,
        cmd("vocadmin", t("Créer des salons vocaux (staff)", "Create voice channels (staff)"))
        .addSubcommand((s) =>
            s
              .setName("create")
              .setDescription(t("Créer un salon vocal", "Create a voice channel"))
              .addStringOption((o) => o.setName("nom").setDescription(t("Nom du vocal", "Voice channel name")).setRequired(true).setMaxLength(80))
              .addIntegerOption((o) => o.setName("limite").setDescription(t("Nombre de places (0 = illimité)", "Number of seats (0 = unlimited)")).setMinValue(0).setMaxValue(99))
              .addBooleanOption((o) => o.setName("prive").setDescription(t("Privé : personne ne peut le rejoindre sans invitation", "Private: nobody can join without an invite")))
              .addIntegerOption((o) => o.setName("nombre").setDescription(t("Combien en créer d'un coup (numérotés, 1-25)", "How many to create at once (numbered, 1-25)")).setMinValue(1).setMaxValue(25))
          )
          .addSubcommand((s) => s.setName("hub").setDescription(t("Créer le salon « ➕ Créer ton vocal » (chacun obtient son vocal)", "Create the \"➕ Create your voice\" channel (everyone gets their own)")))
      ),
      // channels made by the bot
      D(
        P.Administrator,
        cmd("setup", t("Créer ou supprimer les salons automatiquement", "Create or delete the channels automatically"))
          .addSubcommand((s) =>
            s
              .setName("create")
              .setDescription(t("Créer les salons (catégories, règles, général, logs...)", "Create the channels (categories, rules, general, logs...)"))
              .addStringOption((o) => o.setName("modele").setDescription(t("Modèle", "Template")).addChoices({ name: t("Azari : serveur communautaire complet (texte + vocaux, tout branché)", "Azari: full community server (text + voice, all wired)"), value: "azari" }, { name: t("Complet", "Full"), value: "full" }, { name: t("Minimal", "Minimal"), value: "minimal" }))
          )
          .addSubcommand((s) => s.setName("delete").setDescription(t("Supprimer les salons créés par le bot", "Delete the channels the bot created")))
          .addSubcommand((s) =>
            s
              .setName("voc-create")
              .setDescription(t("Créer plein de salons vocaux d'un coup (catégories, trade, gaming, chill...)", "Create lots of voice channels at once (categories, trade, gaming, chill...)"))
              .addStringOption((o) => o.setName("modele").setDescription(t("Modèle", "Template")).addChoices({ name: t("Serveur complet : trade, gaming, support, détente, staff (34 vocaux)", "Full server: trade, gaming, support, chill, staff (34 voice channels)"), value: "big" }, { name: t("Complet (17 vocaux)", "Full (17 voice channels)"), value: "full" }, { name: t("Minimal (4 vocaux)", "Minimal (4 voice channels)"), value: "minimal" }))
          )
          .addSubcommand((s) => s.setName("voc-delete").setDescription(t("Supprimer les vocaux créés par le bot", "Delete the voice channels the bot created")))
          .addSubcommand((s) => s.setName("status").setDescription(t("Voir les salons créés par le bot", "See the channels the bot created")))
      ),
      // the web dashboard (only the owner gets a login link)
      D(P.Administrator, cmd("dashboard", t("Lien de connexion au panneau d'administration (propriétaire seulement)", "Login link to the admin dashboard (owner only)"))),
      // supporter roles: the server tag, a text in the status
      D(
        P.ManageRoles,
        cmd("supporter", t("Rôles pour ceux qui mettent le tag du serveur ou /azari en statut", "Roles for people who wear the server tag or /azari in their status"))
          .addSubcommand((s) => s.setName("tag").setDescription(t("Rôle pour ceux qui affichent le tag du serveur (vide = le bot le crée)", "Role for people who show the server tag (empty = the bot makes it)")).addRoleOption((o) => o.setName("role").setDescription(t("Le rôle", "The role"))).addChannelOption((o) => o.setName("salon").setDescription(t("Le salon où remercier les nouveaux supporters", "The channel where new supporters are thanked")).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)))
          .addSubcommand((s) =>
            s
              .setName("statut")
              .setDescription(t("Rôle pour ceux qui ont un texte dans leur statut (vide = le bot le crée)", "Role for people with a text in their status (empty = the bot makes it)"))
              .addStringOption((o) => o.setName("texte").setDescription(t("Le texte à avoir dans le statut (par défaut /azari)", "The text to have in the status (default /azari)")).setMaxLength(60))
              .addRoleOption((o) => o.setName("role").setDescription(t("Le rôle", "The role")))
              .addChannelOption((o) => o.setName("salon").setDescription(t("Le salon où remercier les nouveaux supporters", "The channel where new supporters are thanked")).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
          )
          .addSubcommand((s) => s.setName("salon").setDescription(t("Choisir 1 ou 2 salons pour les remerciements (vide = plus de message)", "Pick 1 or 2 thank-you channels (empty = no message)")).addChannelOption((o) => o.setName("salon").setDescription(t("Le 1er salon", "The 1st channel")).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)).addChannelOption((o) => o.setName("salon2").setDescription(t("Le 2e salon", "The 2nd channel")).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)).addStringOption((o) => o.setName("langue").setDescription(t("Langue du message dans le 1er salon (français par défaut)", "Message language in the 1st channel (French by default)")).addChoices({ name: "🇫🇷 Français", value: "fr" }, { name: "🇬🇧 English", value: "en" })).addStringOption((o) => o.setName("langue2").setDescription(t("Langue du message dans le 2e salon (français par défaut)", "Message language in the 2nd channel (French by default)")).addChoices({ name: "🇫🇷 Français", value: "fr" }, { name: "🇬🇧 English", value: "en" })))
          .addSubcommand((s) => s.setName("voir").setDescription(t("Voir les rôles supporters", "See the supporter roles")))
          .addSubcommand((s) => s.setName("verifier").setDescription(t("Voir ce que le bot voit pour un membre (tag, statut) et mettre ses rôles à jour", "See what the bot sees for a member (tag, status) and update their roles")).addUserOption((o) => o.setName("membre").setDescription(t("Le membre (vide = toi)", "The member (empty = you)"))))
          .addSubcommand((s) => s.setName("couper").setDescription(t("Arrêter un des deux rôles", "Stop one of the two roles")).addStringOption((o) => o.setName("type").setDescription(t("Lequel", "Which one")).setRequired(true).addChoices({ name: t("🏷️ Tag du serveur", "🏷️ Server tag"), value: "tag" }, { name: t("💬 Statut", "💬 Status"), value: "statut" })))
      ),
      // animated server emojis
      D(
        P.ManageGuildExpressions,
        cmd("emoji", t("Créer des emojis animés pour le serveur", "Make animated emojis for the server"))
          .addSubcommand((s) =>
            s
              .setName("pack")
              .setDescription(t("Ajouter le pack d'emojis du serveur (logo, VIP, étoile, W / L…)", "Add the server's emoji pack (logo, VIP, star, W / L…)"))
              .addStringOption((o) => o.setName("emoji").setDescription(t("Un seul emoji du pack (vide = tout le pack)", "Only one emoji of the pack (empty = the whole pack)")).addChoices(...gfx.EMOJI_PACK.map((p) => ({ name: p.label, value: p.id }))))
          )
          .addSubcommand((s) =>
            s
              .setName("texte")
              .setDescription(t("Créer un emoji animé avec ton texte (GG, KZ, W…)", "Make an animated emoji with your text (GG, KZ, W…)"))
              .addStringOption((o) => o.setName("texte").setDescription(t("1 à 6 caractères", "1 to 6 characters")).setRequired(true).setMaxLength(6))
              .addStringOption((o) => o.setName("animation").setDescription(t("L'animation (reflet par défaut)", "The animation (shine by default)")).addChoices(...Object.entries(EMOJI_STYLE_LABELS).map(([value, name]) => ({ name, value }))))
              .addStringOption((o) => o.setName("couleur").setDescription(t("La couleur (violet par défaut)", "The colour (purple by default)")).addChoices(...Object.entries(EMOJI_COLOR_LABELS).map(([value, name]) => ({ name, value }))))
              .addStringOption((o) => o.setName("fond").setDescription(t("Le fond (rond par défaut)", "The background (round by default)")).addChoices({ name: t("⭕ Rond", "⭕ Round"), value: "rond" }, { name: t("⬛ Carré arrondi", "⬛ Rounded square"), value: "carre" }, { name: t("✖️ Aucun (juste le texte)", "✖️ None (just the text)"), value: "none" }))
              .addStringOption((o) => o.setName("nom").setDescription(t("Le nom de l'emoji (vide = az_texte)", "The emoji name (empty = az_text)")).setMaxLength(32))
          )
      ),
      // rules: nobody sees the server before accepting them
      D(
        P.Administrator,
        cmd("reglement", t("Règlement à accepter pour voir le serveur", "Rules to accept before seeing the server"))
          .addSubcommand((s) =>
            s
              .setName("setup")
              .setDescription(t("Poster le règlement et cacher le reste du serveur aux non-vérifiés", "Post the rules and hide the rest of the server from unverified people"))
              .addChannelOption((o) => o.setName("salon").setDescription(t("Le salon du règlement (vide = celui-ci)", "The rules channel (empty = this one)")).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
              .addRoleOption((o) => o.setName("role").setDescription(t("Le rôle donné en acceptant (vide = le bot crée « ✅ Vérifié »)", "The role given on accept (empty = the bot makes \"✅ Vérifié\")")))
              .addBooleanOption((o) => o.setName("membres_actuels").setDescription(t("Donner l'accès aux membres déjà présents (oui par défaut)", "Give access to the members already here (yes by default)")))
          )
          .addSubcommand((s) => s.setName("modifier").setDescription(t("Changer le titre, les règles, le message de fin, le bouton et la couleur", "Change the title, the rules, the closing message, the button and the colour")))
          .addSubcommand((s) => s.setName("apercu").setDescription(t("Voir le règlement tel qu'il sera affiché (juste pour toi)", "See the rules as they will look (only for you)")))
          .addSubcommand((s) => s.setName("defaut").setDescription(t("Remettre le texte du règlement d'origine", "Put the original rules text back")))
          .addSubcommand((s) => s.setName("off").setDescription(t("Plus besoin d'accepter : tout le monde voit le serveur, le règlement reste affiché", "No need to accept any more: everyone sees the server")))
          .addSubcommand((s) => s.setName("poster").setDescription(t("Poster le règlement (sans bouton si personne ne doit l'accepter)", "Post the rules")).addChannelOption((o) => o.setName("salon").setDescription(t("Où (vide = ici)", "Where")).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)))
          .addSubcommand((s) => s.setName("status").setDescription(t("Voir l'état du règlement", "See the state of the rules")))
      ),
      // economy
      cmd("coins", t("Économie : solde, daily, payer, classement, boutique", "Economy: balance, daily, pay, ranking, shop"))
        .addSubcommand((s) => s.setName("solde").setDescription(t("Voir ton solde (ou celui d'un membre)", "See your balance (or a member's)")).addUserOption((o) => o.setName("membre").setDescription(t("Le membre", "The member"))))
        .addSubcommand((s) => s.setName("daily").setDescription(t("Récupérer tes pièces du jour", "Get your daily coins")))
        .addSubcommand((s) =>
          s
            .setName("payer")
            .setDescription(t("Donner des pièces à un membre", "Give coins to a member"))
            .addUserOption((o) => o.setName("membre").setDescription(t("Le membre", "The member")).setRequired(true))
            .addIntegerOption((o) => o.setName("montant").setDescription(t("Combien", "How much")).setMinValue(1).setMaxValue(1_000_000).setRequired(true))
        )
        .addSubcommand((s) => s.setName("top").setDescription(t("Les plus riches", "The richest")))
        .addSubcommand((s) => s.setName("boutique").setDescription(t("Les rôles à acheter", "The roles to buy")))
        .addSubcommand((s) => s.setName("acheter").setDescription(t("Acheter un rôle de la boutique", "Buy a role from the shop")).addIntegerOption((o) => o.setName("numero").setDescription(t("Numéro dans la boutique", "Number in the shop")).setMinValue(1).setMaxValue(25).setRequired(true))),
      D(
        P.ManageGuild,
        cmd("ecoadmin", t("Gérer l'économie : donner, retirer, boutique", "Manage the economy: give, take, shop"))
          .addSubcommand((s) => s.setName("donner").setDescription(t("Donner des pièces", "Give coins")).addUserOption((o) => o.setName("membre").setDescription(t("Le membre", "The member")).setRequired(true)).addIntegerOption((o) => o.setName("montant").setDescription(t("Combien", "How much")).setMinValue(1).setMaxValue(10_000_000).setRequired(true)))
          .addSubcommand((s) => s.setName("retirer").setDescription(t("Retirer des pièces", "Take coins")).addUserOption((o) => o.setName("membre").setDescription(t("Le membre", "The member")).setRequired(true)).addIntegerOption((o) => o.setName("montant").setDescription(t("Combien", "How much")).setMinValue(1).setMaxValue(10_000_000).setRequired(true)))
          .addSubcommand((s) => s.setName("boutique-ajouter").setDescription(t("Mettre un rôle en vente", "Put a role on sale")).addRoleOption((o) => o.setName("role").setDescription(t("Le rôle", "The role")).setRequired(true)).addIntegerOption((o) => o.setName("prix").setDescription(t("Le prix en pièces", "The price in coins")).setMinValue(1).setMaxValue(10_000_000).setRequired(true)))
          .addSubcommand((s) => s.setName("boutique-retirer").setDescription(t("Retirer un rôle de la boutique", "Remove a role from the shop")).addIntegerOption((o) => o.setName("numero").setDescription(t("Numéro dans la boutique", "Number in the shop")).setMinValue(1).setMaxValue(25).setRequired(true)))
      ),
      cmd("morpion", t("Morpion contre un membre", "Tic-tac-toe against a member")).addUserOption((o) => o.setName("adversaire").setDescription(t("Ton adversaire", "Your opponent")).setRequired(true)),
      cmd("puissance4", t("Puissance 4 contre un membre", "Connect 4 against a member")).addUserOption((o) => o.setName("adversaire").setDescription(t("Ton adversaire", "Your opponent")).setRequired(true)),
      D(P.ManageGuild, cmd("comptage", t("Salon de comptage 1, 2, 3… (refaire = enlever)", "Counting channel 1, 2, 3… (again = remove)")).addChannelOption((o) => o.setName("salon").setDescription(t("Le salon (vide = celui-ci)", "The channel (empty = this one)")).addChannelTypes(ChannelType.GuildText))),
      D(
        P.ManageGuild,
        cmd("compteurs", t("Salons compteurs (membres, trades, vouches)", "Counter channels (members, trades, vouches)"))
          .addSubcommand((s) => s.setName("creer").setDescription(t("Créer la catégorie des compteurs en haut du serveur", "Create the counters category at the top of the server")))
          .addSubcommand((s) => s.setName("supprimer").setDescription(t("Supprimer les compteurs", "Delete the counters")))
      ),
      cmd("invites", t("Invitations : qui a invité qui", "Invites: who invited whom"))
        .addSubcommand((s) => s.setName("voir").setDescription(t("Les invitations d'un membre", "A member's invites")).addUserOption((o) => o.setName("membre").setDescription(t("Le membre (vide = toi)", "The member (empty = you)"))))
        .addSubcommand((s) => s.setName("top").setDescription(t("Le classement des inviteurs", "The inviters ranking")))
        .addSubcommand((s) => s.setName("salon").setDescription(t("Salon où chaque arrivée affiche qui l'a invitée (staff)", "Channel announcing who invited each newcomer (staff)")).addChannelOption((o) => o.setName("salon").setDescription(t("Le salon (vide = celui-ci)", "The channel (empty = this one)")).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)).addBooleanOption((o) => o.setName("couper").setDescription(t("Oui = arrêter les annonces", "Yes = stop the announcements"))).addIntegerOption((o) => o.setName("faux_jours").setDescription(t("Compte plus jeune que X jours = faux (7 par défaut, 0 = jamais)", "Account younger than X days = fake")).setMinValue(0).setMaxValue(90)))
        .addSubcommand((s) => s.setName("message").setDescription(t("Personnaliser les messages d'arrivée et de départ (staff)", "Customise the join and leave messages (staff)")).addStringOption((o) => o.setName("arrivee").setDescription(t("{user} {inviter} {invites} {count} {age} · « - » = par défaut", "Join message")).setMaxLength(1500)).addStringOption((o) => o.setName("depart").setDescription(t("{name} {inviter} {invites} · « - » = par défaut", "Leave message")).setMaxLength(1500)))
        .addSubcommand((s) => s.setName("bonus").setDescription(t("Ajouter ou retirer des invitations à un membre (staff)", "Add or remove invites (staff)")).addUserOption((o) => o.setName("membre").setDescription(t("Le membre", "The member")).setRequired(true)).addIntegerOption((o) => o.setName("nombre").setDescription(t("Ex : 5 ou -2", "E.g. 5 or -2")).setRequired(true)))
        .addSubcommand((s) => s.setName("reset").setDescription(t("Remettre les invitations à zéro (staff)", "Reset the invites (staff)")).addUserOption((o) => o.setName("membre").setDescription(t("Un membre (vide = tout le monde)", "A member (empty = everyone)")))),
      // channels where only slash commands are allowed
      D(P.ManageGuild, cmd("commandsonly", t("Salon où on ne peut utiliser que les commandes / (refaire = enlever)", "Channel where only / commands are allowed (again = remove)")).addChannelOption((o) => o.setName("salon").setDescription(t("Le salon (vide = celui-ci)", "The channel (empty = this one)")).addChannelTypes(ChannelType.GuildText))),
      // bad words filter
      D(
        P.ManageGuild,
        cmd("antibadwords", t("Filtre des gros mots : liste, sanction, exceptions", "Bad words filter: list, sanction, exceptions"))
          .addSubcommand((s) => s.setName("actif").setDescription(t("Activer ou couper le filtre", "Turn the filter on or off")).addBooleanOption((o) => o.setName("actif").setDescription("on/off").setRequired(true)))
          .addSubcommand((s) => s.setName("ajouter").setDescription(t("Ajouter un mot ou une expression", "Add a word or an expression")).addStringOption((o) => o.setName("mot").setDescription(t("Le mot", "The word")).setRequired(true).setMaxLength(60)))
          .addSubcommand((s) => s.setName("retirer").setDescription(t("Retirer un mot", "Remove a word")).addStringOption((o) => o.setName("mot").setDescription(t("Le mot", "The word")).setRequired(true).setMaxLength(60)))
          .addSubcommand((s) => s.setName("liste").setDescription(t("Voir la liste et les réglages", "See the list and the settings")))
          .addSubcommand((s) => SANCTION(s.setName("sanction").setDescription(t("Que faire à celui qui dit un gros mot (le message est toujours supprimé)", "What happens to whoever says a bad word (the message is always deleted)"))))
          .addSubcommand((s) => s.setName("salon").setDescription(t("Ignorer / ne plus ignorer un salon", "Ignore / stop ignoring a channel")).addChannelOption((o) => o.setName("salon").setDescription(t("Le salon (vide = celui-ci)", "The channel (empty = this one)"))))
          .addSubcommand((s) => s.setName("role").setDescription(t("Ignorer / ne plus ignorer un rôle", "Ignore / stop ignoring a role")).addRoleOption((o) => o.setName("role").setDescription(t("Le rôle", "The role")).setRequired(true)))
          .addSubcommand((s) => s.setName("reset").setDescription(t("Remettre la liste et les réglages par défaut", "Back to the default list and settings")))
      ),
      // the work of the middlemen and indexers
      cmd("mmstats", t("Trades et index faits par les middlemen", "Trades and indexes done by the middlemen")).addUserOption((o) => o.setName("membre").setDescription(t("Un middleman (vide = le classement)", "A middleman (empty = the ranking)"))),
      // scammers blacklist
      D(
        P.ModerateMembers,
        cmd("scam", t("Blacklist des scammers", "Scammers blacklist"))
          .addSubcommand((s) =>
            s
              .setName("add")
              .setDescription(t("Ajouter un scammer", "Add a scammer"))
              .addUserOption((o) => o.setName("membre").setDescription(t("Le scammer", "The scammer")).setRequired(true))
              .addStringOption((o) => o.setName("raison").setDescription(t("Ce qu'il a fait", "What he did")).setRequired(true).setMaxLength(300))
              .addStringOption((o) => o.setName("preuve").setDescription(t("Lien de la preuve (capture, message…)", "Proof link (screenshot, message…)")).setMaxLength(300))
          )
          .addSubcommand((s) => s.setName("remove").setDescription(t("Retirer quelqu'un de la blacklist", "Remove someone from the blacklist")).addUserOption((o) => o.setName("membre").setDescription(t("La personne", "The person")).setRequired(true)))
          .addSubcommand((s) => s.setName("list").setDescription(t("Voir la blacklist", "See the blacklist")))
          .addSubcommand((s) => s.setName("salon").setDescription(t("Salon où les scammers sont affichés (vide = celui-ci)", "Channel where scammers are shown (empty = this one)")).addChannelOption((o) => o.setName("salon").setDescription(t("Le salon", "The channel")).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)))
      ),
      cmd("scamcheck", t("Vérifier si quelqu'un est un scammer connu", "Check if someone is a known scammer")).addUserOption((o) => o.setName("membre").setDescription(t("La personne", "The person")).setRequired(true)),
      // tickets: automatic closing of inactive tickets
      D(
        P.ManageGuild,
        cmd("tickets", t("Fermeture automatique des tickets inactifs", "Automatic closing of inactive tickets"))
          .addSubcommand((s) =>
            s
              .setName("inactif")
              .setDescription(t("Après combien d'heures sans message le bot relance, puis ferme", "After how many hours without a message the bot warns, then closes"))
              .addIntegerOption((o) => o.setName("heures").setDescription(t("Heures sans message avant la relance (0 = jamais)", "Hours without a message before the warning (0 = never)")).setMinValue(0).setMaxValue(720).setRequired(true))
              .addIntegerOption((o) => o.setName("fermeture").setDescription(t("Heures après la relance avant de fermer (défaut 24)", "Hours after the warning before closing (default 24)")).setMinValue(1).setMaxValue(168))
          )
          .addSubcommand((s) => s.setName("status").setDescription(t("Voir les réglages", "See the settings")))
      ),
      // translation in the tickets
      D(
        P.ManageGuild,
        cmd("traduction", t("Traduction automatique FR ⇄ EN dans les tickets", "Automatic FR ⇄ EN translation in tickets"))
          .addSubcommand((s) => s.setName("actif").setDescription(t("Activer ou couper la traduction", "Turn translation on or off")).addBooleanOption((o) => o.setName("actif").setDescription("on/off").setRequired(true)))
          .addSubcommand((s) => s.setName("test").setDescription(t("Tester chaque service de traduction depuis l'hébergeur", "Test each translation service from the host")))
      ),
      // anti-links and anti-spam: everything can be tuned
      D(
        P.ManageGuild,
        cmd("antilink", t("Anti-liens : mode, sanction, sites autorisés, exceptions", "Anti-links: mode, sanction, allowed sites, exceptions"))
          .addSubcommand((s) => s.setName("status").setDescription(t("Voir tous les réglages de l'anti-liens", "See every anti-link setting")))
          .addSubcommand((s) => s.setName("mode").setDescription(t("Quoi bloquer", "What to block")).addStringOption((o) => o.setName("mode").setDescription("off / invites / all").setRequired(true).addChoices({ name: t("Désactivé", "Off"), value: "off" }, { name: t("Invitations Discord seulement", "Discord invites only"), value: "invites" }, { name: t("Tous les liens", "All links"), value: "all" })))
          .addSubcommand((s) => SANCTION(s.setName("sanction").setDescription(t("Que faire à celui qui poste un lien (le message est toujours supprimé)", "What happens to whoever posts a link (the message is always deleted)"))))
          .addSubcommand((s) => s.setName("site").setDescription(t("Autoriser ou retirer un site (ex : youtube.com)", "Allow or remove a site (e.g. youtube.com)")).addStringOption((o) => o.setName("site").setDescription("youtube.com, roblox.com...").setRequired(true).setMaxLength(100)))
          .addSubcommand((s) => s.setName("gifs").setDescription(t("Autoriser les GIF (Tenor, Giphy) et les images Discord", "Allow GIFs (Tenor, Giphy) and Discord images")).addBooleanOption((o) => o.setName("actif").setDescription("on/off").setRequired(true)))
          .addSubcommand((s) => s.setName("salon").setDescription(t("Autoriser / ne plus autoriser les liens dans un salon", "Allow / stop allowing links in a channel")).addChannelOption((o) => o.setName("salon").setDescription(t("Le salon (vide = celui-ci)", "The channel (empty = this one)"))))
          .addSubcommand((s) => s.setName("role").setDescription(t("Autoriser / ne plus autoriser un rôle à poster des liens", "Allow / stop allowing a role to post links")).addRoleOption((o) => o.setName("role").setDescription(t("Le rôle", "The role")).setRequired(true)))
          .addSubcommand((s) => s.setName("message").setDescription(t("Le message affiché ({user} = la personne). Vide = message par défaut", "The message shown ({user} = the person). Empty = default")).addStringOption((o) => o.setName("texte").setDescription("{user}").setMaxLength(300)))
          .addSubcommand((s) => s.setName("reset").setDescription(t("Remettre tous les réglages de l'anti-liens par défaut", "Reset every anti-link setting")))
      ),
      D(
        P.ManageGuild,
        cmd("antispam", t("Anti-spam : limite, sanction, mentions, majuscules, exceptions", "Anti-spam: limit, sanction, mentions, caps, exceptions"))
          .addSubcommand((s) => s.setName("status").setDescription(t("Voir tous les réglages de l'anti-spam", "See every anti-spam setting")))
          .addSubcommand((s) => s.setName("actif").setDescription(t("Activer ou couper l'anti-spam", "Turn the anti-spam on or off")).addBooleanOption((o) => o.setName("actif").setDescription("on/off").setRequired(true)))
          .addSubcommand((s) =>
            s
              .setName("limite")
              .setDescription(t("Combien de messages en combien de secondes = spam", "How many messages in how many seconds = spam"))
              .addIntegerOption((o) => o.setName("messages").setDescription("2-100").setMinValue(2).setMaxValue(100).setRequired(true))
              .addIntegerOption((o) => o.setName("secondes").setDescription("2-120").setMinValue(2).setMaxValue(120).setRequired(true))
          )
          .addSubcommand((s) => SANCTION(s.setName("sanction").setDescription(t("Que faire au spammeur", "What happens to the spammer"))))
          .addSubcommand((s) => s.setName("nettoyage").setDescription(t("Supprimer aussi les messages du spam", "Also delete the spam messages")).addBooleanOption((o) => o.setName("actif").setDescription("on/off").setRequired(true)))
          .addSubcommand((s) => s.setName("mentions").setDescription(t("Mentions max dans un message (0 = illimité)", "Max mentions in one message (0 = unlimited)")).addIntegerOption((o) => o.setName("max").setDescription("0-50").setMinValue(0).setMaxValue(50).setRequired(true)))
          .addSubcommand((s) => s.setName("doublons").setDescription(t("Même message répété max (en 30 s, 0 = illimité)", "Same message repeated max (in 30 s, 0 = unlimited)")).addIntegerOption((o) => o.setName("max").setDescription("0-20").setMinValue(0).setMaxValue(20).setRequired(true)))
          .addSubcommand((s) => s.setName("majuscules").setDescription(t("% de MAJUSCULES max dans un message (0 = illimité)", "Max % of CAPS in a message (0 = unlimited)")).addIntegerOption((o) => o.setName("pourcent").setDescription("0, 50-100").setMinValue(0).setMaxValue(100).setRequired(true)))
          .addSubcommand((s) => s.setName("mots").setDescription(t("Mots max dans un message (0 = illimité)", "Max words in a message (0 = unlimited)")).addIntegerOption((o) => o.setName("max").setDescription("0, 5-2000").setMinValue(0).setMaxValue(2000).setRequired(true)))
          .addSubcommand((s) => s.setName("emojis").setDescription(t("Emojis max dans un message (0 = illimité)", "Max emojis in a message (0 = unlimited)")).addIntegerOption((o) => o.setName("max").setDescription("0-100").setMinValue(0).setMaxValue(100).setRequired(true)))
          .addSubcommand((s) => s.setName("salon").setDescription(t("Ignorer / ne plus ignorer un salon", "Ignore / stop ignoring a channel")).addChannelOption((o) => o.setName("salon").setDescription(t("Le salon (vide = celui-ci)", "The channel (empty = this one)"))))
          .addSubcommand((s) => s.setName("role").setDescription(t("Ignorer / ne plus ignorer un rôle", "Ignore / stop ignoring a role")).addRoleOption((o) => o.setName("role").setDescription(t("Le rôle", "The role")).setRequired(true)))
          .addSubcommand((s) => s.setName("reset").setDescription(t("Remettre tous les réglages de l'anti-spam par défaut", "Reset every anti-spam setting")))
      ),
      // logs and security
      D(
        P.ManageGuild,
        cmd("logs", t("Salon des logs des tickets (ouverts, pris, fermés...)", "Ticket logs channel (opened, taken, closed...)"))
          .addSubcommand((s) => s.setName("here").setDescription(t("Utiliser ce salon", "Use this channel")))
          .addSubcommand((s) => s.setName("off").setDescription(t("Couper les logs", "Turn logs off")))
      ),
      D(
        P.ManageGuild,
        cmd("security", t("Anti-raid et résumé de la sécurité", "Anti-raid and security summary"))
          .addSubcommand((s) => s.setName("status").setDescription(t("Voir les réglages", "See the settings")))
          .addSubcommand((s) => s.setName("antiraid").setDescription(t("Anti-raid (5 arrivées en 10 s)", "Anti-raid (5 joins in 10 s)")).addBooleanOption((o) => o.setName("actif").setDescription("on/off").setRequired(true)))
      ),
    ];
    const out = list.map((b) => b.toJSON());
    if (MM_ON) return out;
    // without the middleman: no vouches, no middleman stats, no middleman application
    for (const c of out) {
      if (c.name === "ticketpanel") c.options[0].choices = c.options[0].choices.filter((x) => x.value !== "middleman");
      if (c.name === "apps") c.options = c.options.filter((o) => o.name !== "mmrole");
      if (c.name === "ticketpanel") c.description = t("Poster un panneau de tickets (accès VIP, récompense)", "Post a ticket panel (VIP access, reward)");
    }
    return out.filter((c) => !MM_ONLY.has(c.name));
  }
  const NAMES = new Set(["rank", "leaderboard", "levels", "xp", "ban", "unban", "kick", "timeout", "untimeout", "warn", "warnings", "clearwarns", "clear", "welcome", "rolepanel", "poll", "giveaway", "suggest", "suggestions", "8ball", "coinflip", "dice", "avatar", "userinfo", "serverinfo", "ping", "help", "logs", "security", "setup", "quiz", "autoquiz", "lock", "unlock", "ticketpanel", "apps", "vouch", "vouchadmin", "vocadmin", "antilink", "antispam", "traduction", "reglement", "scam", "scamcheck", "tickets", "commandsonly", "antibadwords", "mmstats", "coins", "ecoadmin", "morpion", "puissance4", "emoji", "supporter", "dashboard", "pingroles", "salons", "fonds", "theme", "comptage", "compteurs", "invites", "ticket", "musique", "backup", "casino", "vouches", "recrutement", "staff", "pfp"]);

  /* ---------- command handlers ---------- */
  const H = {};

  H.rank = async (i) => {
    const user = i.options.getUser("membre") || i.user;
    const xp = db.xp[user.id] || 0;
    const l = levelOf(xp);
    await i.deferReply();
    const member = await i.guild.members.fetch(user.id).catch(() => null);
    const name = member?.displayName || user.username;
    const card = picture("rank.png", gfx.rank({ name, level: l.level, into: l.into, need: l.need, rank: rankOf(user.id), xp, label: cardLabel(), avatar: await loadAvatar(member || user) }));
    const e = embed().setAuthor({ name: user.username, iconURL: user.displayAvatarURL?.() }).setTitle(t(`Niveau ${l.level}`, `Level ${l.level}`)).setImage(card.url);
    return i.editReply({ embeds: [e], files: [card.file] });
  };

  H.leaderboard = async (i) => {
    const top = Object.entries(db.xp).sort((a, b) => b[1] - a[1]).slice(0, 10);
    if (!top.length) return reply(i, t("Personne n'a encore d'XP.", "Nobody has XP yet."));
    await i.deferReply();
    const rows = await Promise.all(
      top.map(async ([id, xp]) => {
        const m = await i.guild.members.fetch(id).catch(() => null);
        const l = levelOf(xp);
        return { name: m?.displayName || m?.user?.username || t("Ancien membre", "Former member"), level: l.level, into: l.into, need: l.need, xp, avatar: m ? await loadAvatar(m, 64) : null };
      })
    );
    const card = picture("leaderboard.png", gfx.leaderboard(rows, cardLabel()));
    return i.editReply({ embeds: [embed(0xf1c40f).setTitle(t("🏆 Classement", "🏆 Leaderboard")).setImage(card.url)], files: [card.file] });
  };

  H.levels = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    const cfg = db.cfg.levels;
    const sub = i.options.getSubcommand();
    if (sub === "toggle") {
      cfg.on = !cfg.on;
      save();
      return reply(i, ok(cfg.on ? t("Niveaux activés.", "Levels on.") : t("Niveaux coupés.", "Levels off.")));
    }
    if (sub === "announce") {
      cfg.announce = !cfg.announce;
      save();
      return reply(i, ok(cfg.announce ? t("Annonce de niveau activée.", "Level-up messages on.") : t("Annonce de niveau coupée.", "Level-up messages off.")));
    }
    if (sub === "reward-add") {
      const level = i.options.getInteger("niveau");
      const role = i.options.getRole("role");
      cfg.rewards = cfg.rewards.filter((r) => r.level !== level);
      cfg.rewards.push({ level, roleId: role.id });
      cfg.rewards.sort((a, b) => a.level - b.level);
      save();
      return reply(i, ok(t(`Le rôle ${role} sera donné au niveau ${level}.`, `${role} will be given at level ${level}.`)));
    }
    if (sub === "reward-remove") {
      const level = i.options.getInteger("niveau");
      const before = cfg.rewards.length;
      cfg.rewards = cfg.rewards.filter((r) => r.level !== level);
      save();
      return reply(i, before === cfg.rewards.length ? no(t("Aucune récompense à ce niveau.", "No reward at that level.")) : ok(t("Récompense retirée.", "Reward removed.")));
    }
    if (sub === "rewards-sync") {
      if (!cfg.rewards.length) return reply(i, no(t("Aucune récompense de niveau : `/levels reward-add` d'abord.", "No level reward yet.")));
      await i.deferReply({ flags: ephemeral });
      const all = await Promise.resolve(i.guild.members.fetch()).catch(() => null);
      let done = 0;
      for (const m of all?.values?.() || []) {
        if (m.user?.bot || !db.xp[m.id]) continue;
        const before = [...(m.roles?.cache?.keys?.() || [])].length;
        await giveRewards(m, levelOf(db.xp[m.id]).level);
        if ([...(m.roles?.cache?.keys?.() || [])].length !== before) done++;
      }
      const bad = cfg.rewards.filter((r) => rewardProblem(i.guild, r.roleId));
      return i.editReply(bad.length ? no(t(`Rôles redonnés à ${done} membre(s), mais **${bad.length}** rôle(s) ne peuvent pas être donnés : regarde \`/levels rewards\`.`, "Some roles cannot be given.")) : ok(t(`Rôles de niveau vérifiés : ${done} membre(s) mis à jour.`, `Level roles checked: ${done} member(s) updated.`)));
    }
    if (sub === "rewards") {
      const text = cfg.rewards.length
        ? cfg.rewards
            .map((r) => {
              const why = rewardProblem(i.guild, r.roleId);
              return `${why ? "❌" : "✅"} ${t("Niveau", "Level")} **${r.level}** → <@&${r.roleId}>${why ? ` · **${why}**` : ""}`;
            })
            .join("\n") + t("\n\n-# ❌ = ce rôle ne peut pas être donné : corrige le problème, puis `/levels rewards-sync` redonne les rôles à tout le monde.", "")
        : t("Aucune récompense. Ajoute-en avec `/levels reward-add`.", "No rewards. Add one with `/levels reward-add`.");
      return i.reply({ embeds: [embed().setTitle(t("🎁 Récompenses de niveau", "🎁 Level rewards")).setDescription(text)], flags: ephemeral, allowedMentions: { parse: [] } });
    }
    if (sub === "channel") {
      const channel = i.options.getChannel("salon");
      cfg.channelId = channel?.id || "";
      save();
      return reply(i, ok(channel ? t(`Les passages de niveau s'afficheront dans ${channel}.`, `Level-ups will be shown in ${channel}.`) : t("Les passages de niveau s'afficheront là où la personne écrit.", "Level-ups will be shown where the person writes.")));
    }
    if (sub === "xpchannel") {
      const channel = i.options.getChannel("salon");
      cfg.xpChannelId = channel?.id || "";
      save();
      return reply(i, ok(channel ? t(`Un message sera posté dans ${channel} à chaque palier de ${cfg.xpStep} XP.`, `A message will be posted in ${channel} at every ${cfg.xpStep} XP.`) : t("Messages de palier d'XP coupés.", "XP step messages turned off.")));
    }
    if (sub === "xpstep") {
      cfg.xpStep = i.options.getInteger("montant");
      save();
      return reply(i, ok(t(`Un message sera posté tous les ${cfg.xpStep} XP${cfg.xpChannelId ? "" : " (choisis aussi un salon avec `/levels xpchannel`)"}.`, `A message will be posted every ${cfg.xpStep} XP${cfg.xpChannelId ? "" : " (also pick a channel with `/levels xpchannel`)"}.`)));
    }
    if (sub === "voice") {
      const on = i.options.getBoolean("actif");
      const rate = i.options.getInteger("xp");
      const people = i.options.getInteger("personnes");
      if (on !== null && on !== undefined) cfg.voiceOn = on;
      if (rate !== null && rate !== undefined) cfg.voiceXp = rate;
      if (people !== null && people !== undefined) cfg.voiceMinPeople = people;
      save();
      return reply(i, cfg.voiceOn && cfg.voiceXp > 0
        ? ok(t(`XP en vocal : **${cfg.voiceXp} XP par minute**, avec au moins **${cfg.voiceMinPeople} personne${cfg.voiceMinPeople > 1 ? "s" : ""}** dans le vocal (sourdine « casque » = rien, salon AFK = rien).`, `Voice XP: **${cfg.voiceXp} XP per minute**, with at least **${cfg.voiceMinPeople} ${cfg.voiceMinPeople > 1 ? "people" : "person"}** in the voice channel (deafened = nothing, AFK channel = nothing).`))
        : ok(t("XP en vocal coupé.", "Voice XP turned off.")));
    }
    if (sub === "classement") {
      const channel = i.options.getChannel?.("salon") || i.channel;
      if (!channel?.send) return reply(i, no(t("Je ne peux pas écrire dans ce salon.", "I cannot write in that channel.")));
      await i.deferReply({ flags: ephemeral });
      if (cfg.boardChannelId && cfg.boardMsgId) {
        const oldCh = await Promise.resolve(i.guild.channels.fetch(cfg.boardChannelId)).catch(() => null);
        const old = await Promise.resolve(oldCh?.messages?.fetch?.(cfg.boardMsgId)).catch(() => null);
        await old?.delete?.().catch(() => {});
      }
      const message = await Promise.resolve(channel.send(await xpBoardBody(i.guild))).catch(() => null);
      if (!message) return i.editReply(no(t("Je ne peux pas écrire dans ce salon.", "I cannot write in that channel.")));
      cfg.boardChannelId = channel.id;
      cfg.boardMsgId = message.id;
      boardShown = xpBoardSig(i.guild);
      save(true);
      return i.editReply(ok(t(`Classement XP posté dans <#${channel.id}> : il se met à jour tout seul.`, `XP leaderboard posted in <#${channel.id}>: it updates by itself.`)));
    }
    if (sub === "quiz-xp") {
      cfg.quizXp = i.options.getInteger("montant");
      save();
      return reply(i, ok(t(`Une bonne réponse au quiz rapporte ${cfg.quizXp} XP.`, `A right quiz answer wins ${cfg.quizXp} XP.`)));
    }
    if (sub === "roles-create") {
      if (need_perm(i, P.ManageRoles)) return;
      if (db.setup.levelRoles.length) {
        await i.deferReply({ flags: ephemeral });
        const n = await refreshLevelRoles(i.guild);
        return i.editReply(ok(t(`${n} rôle(s) de niveau mis à jour (noms et couleurs).`, `${n} level role(s) updated (names and colours).`)));
      }
      await i.deferReply({ flags: ephemeral });
      try {
        const n = await createLevelRoles(i.guild);
        return i.editReply(ok(t(`${n} rôles créés et branchés : ${db.cfg.levels.rewards.filter((r) => db.setup.levelRoles.includes(r.roleId)).map((r) => `niveau ${r.level} → <@&${r.roleId}>`).join(", ")}.\nIls sont donnés automatiquement, et le plus haut remplace le précédent.`, `${n} roles created and connected: ${db.cfg.levels.rewards.filter((r) => db.setup.levelRoles.includes(r.roleId)).map((r) => `level ${r.level} → <@&${r.roleId}>`).join(", ")}.\nThey are given automatically, and the highest replaces the previous one.`)));
      } catch (error) {
        save(true);
        console.error("⚠️ Level roles error:", error?.message || error);
        return i.editReply(no(t("Je n'ai pas pu tout créer (il me faut la permission « Gérer les rôles »). `/levels roles-delete` supprime ce qui a été créé.", "I could not create everything (I need the Manage Roles permission). `/levels roles-delete` removes what was created.")));
      }
    }
    if (sub === "roles-delete") {
      if (need_perm(i, P.ManageRoles)) return;
      if (!db.setup.levelRoles.length) return reply(i, no(t("Le bot n'a créé aucun rôle de niveau.", "The bot created no level roles.")));
      await i.deferReply({ flags: ephemeral });
      const n = await removeLevelRoles(i.guild);
      return i.editReply(ok(t(`${n} rôle(s) de niveau supprimé(s).`, `${n} level role(s) deleted.`)));
    }
    if (sub === "stack") {
      cfg.stack = !cfg.stack;
      save();
      return reply(i, ok(cfg.stack ? t("Tous les rôles de niveau sont gardés.", "Every level role is kept.") : t("Seul le rôle de niveau le plus haut est gardé.", "Only the highest level role is kept.")));
    }
    if (sub === "ignore") {
      const has = cfg.ignored.includes(i.channelId);
      cfg.ignored = has ? cfg.ignored.filter((c) => c !== i.channelId) : [...cfg.ignored, i.channelId];
      save();
      return reply(i, ok(has ? t("Ce salon donne de l'XP.", "This channel gives XP.") : t("Ce salon ne donne plus d'XP.", "This channel no longer gives XP.")));
    }
  };

  H.xp = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    const sub = i.options.getSubcommand();
    const user = i.options.getUser("membre");
    if (sub === "reset") delete db.xp[user.id];
    else {
      const amount = i.options.getInteger("montant");
      db.xp[user.id] = Math.max(0, (db.xp[user.id] || 0) + (sub === "add" ? amount : -amount));
    }
    save();
    const member = await i.guild.members.fetch(user.id).catch(() => null);
    if (member) await giveRewards(member, levelOf(db.xp[user.id] || 0).level);
    return reply(i, ok(`${user.username}: ${db.xp[user.id] || 0} XP (${t("niveau", "level")} ${levelOf(db.xp[user.id] || 0).level})`));
  };

  /* moderation */
  const reasonOf = (i) => i.options.getString("raison") || t("Aucune raison", "No reason");
  const targetMember = async (i) => i.options.getMember?.("membre") || (await i.guild.members.fetch(i.options.getUser("membre").id).catch(() => null));

  H.ban = async (i) => {
    if (need_perm(i, P.BanMembers)) return;
    const user = i.options.getUser("membre");
    const member = await targetMember(i);
    const problem = canAct(i, member);
    if (problem) return reply(i, no(problem));
    const reason = reasonOf(i);
    try {
      await i.guild.members.ban(user.id, { reason: `${i.user.username}: ${reason}` });
    } catch {
      return reply(i, no(t("Je n'ai pas pu bannir cette personne.", "I could not ban this person.")));
    }
    await log(i.guild, `🔨 **Ban** ${user} (${user.id})\n${t("Par", "By")} ${i.user}  ·  ${reason}`, 0xed4245);
    return i.reply({ content: ok(t(`${user.username} est banni. (${reason})`, `${user.username} is banned. (${reason})`)) });
  };
  H.unban = async (i) => {
    if (need_perm(i, P.BanMembers)) return;
    const id = i.options.getString("id").trim();
    try {
      await i.guild.bans.remove(id, `${i.user.username}`);
    } catch {
      return reply(i, no(t("Cet utilisateur n'est pas banni.", "This user is not banned.")));
    }
    await log(i.guild, `♻️ **Unban** <@${id}>  ·  ${t("par", "by")} ${i.user}`, 0x2ecc71);
    return reply(i, ok(t("Débanni.", "Unbanned.")));
  };
  H.kick = async (i) => {
    if (need_perm(i, P.KickMembers)) return;
    const member = await targetMember(i);
    if (!member) return reply(i, no(t("Membre introuvable.", "Member not found.")));
    const problem = canAct(i, member);
    if (problem) return reply(i, no(problem));
    const reason = reasonOf(i);
    try {
      await member.kick(`${i.user.username}: ${reason}`);
    } catch {
      return reply(i, no(t("Je n'ai pas pu expulser cette personne.", "I could not kick this person.")));
    }
    await log(i.guild, `👢 **Kick** ${member.user}  ·  ${t("par", "by")} ${i.user}  ·  ${reason}`, 0xe67e22);
    return i.reply({ content: ok(t(`${member.user.username} est expulsé. (${reason})`, `${member.user.username} was kicked. (${reason})`)) });
  };
  H.timeout = async (i) => {
    if (need_perm(i, P.ModerateMembers)) return;
    const member = await targetMember(i);
    if (!member) return reply(i, no(t("Membre introuvable.", "Member not found.")));
    const problem = canAct(i, member);
    if (problem) return reply(i, no(problem));
    const ms = parseDuration(i.options.getString("duree"));
    if (!ms || ms > 28 * 86_400_000) return reply(i, no(t("Durée invalide (ex : 10m, 2h, 1j ; maximum 28 jours).", "Invalid duration (e.g. 10m, 2h, 1d; 28 days max).")));
    const reason = reasonOf(i);
    try {
      await member.timeout(ms, `${i.user.username}: ${reason}`);
    } catch {
      return reply(i, no(t("Je n'ai pas pu mettre cette personne en sourdine.", "I could not time this person out.")));
    }
    await log(i.guild, `🔇 **Timeout** ${member.user} ${fmtDuration(ms)}  ·  ${t("par", "by")} ${i.user}  ·  ${reason}`, 0xe67e22);
    return i.reply({ content: ok(t(`${member.user.username} est en sourdine pendant ${fmtDuration(ms)}.`, `${member.user.username} is timed out for ${fmtDuration(ms)}.`)) });
  };
  H.untimeout = async (i) => {
    if (need_perm(i, P.ModerateMembers)) return;
    const member = await targetMember(i);
    if (!member) return reply(i, no(t("Membre introuvable.", "Member not found.")));
    await member.timeout(null).catch(() => {});
    return reply(i, ok(t("Sourdine retirée.", "Timeout removed.")));
  };
  H.warn = async (i) => {
    if (need_perm(i, P.ModerateMembers)) return;
    const user = i.options.getUser("membre");
    if (user.bot) return reply(i, no(t("Impossible sur un bot.", "Not possible on a bot.")));
    const reason = i.options.getString("raison");
    (db.warns[user.id] = db.warns[user.id] || []).push({ by: i.user.id, reason, at: Date.now() });
    save();
    await log(i.guild, `⚠️ **Warn** ${user}  ·  ${t("par", "by")} ${i.user}  ·  ${reason}  (${db.warns[user.id].length})`, 0xf1c40f);
    user.send?.(t(`⚠️ Tu as reçu un avertissement sur **${i.guild.name}** : ${reason}`, `⚠️ You got a warning on **${i.guild.name}**: ${reason}`))?.catch?.(() => {});
    return i.reply({ content: ok(t(`${user.username} est averti (${db.warns[user.id].length} au total). ${reason}`, `${user.username} was warned (${db.warns[user.id].length} total). ${reason}`)) });
  };
  H.warnings = async (i) => {
    if (need_perm(i, P.ModerateMembers)) return;
    const user = i.options.getUser("membre");
    const list = db.warns[user.id] || [];
    if (!list.length) return reply(i, t(`${user.username} n'a aucun avertissement.`, `${user.username} has no warnings.`));
    const lines = list.slice(-15).map((w, n) => `**${n + 1}.** <t:${Math.floor(w.at / 1000)}:d>  ·  ${w.reason}  ·  <@${w.by}>`);
    return i.reply({ embeds: [embed(0xf1c40f).setTitle(`⚠️ ${user.username}  ·  ${list.length}`).setDescription(lines.join("\n"))], flags: ephemeral, allowedMentions: { parse: [] } });
  };
  H.clearwarns = async (i) => {
    if (need_perm(i, P.ModerateMembers)) return;
    const user = i.options.getUser("membre");
    delete db.warns[user.id];
    save();
    return reply(i, ok(t("Avertissements effacés.", "Warnings cleared.")));
  };
  /* ---------- voice channels: /voc, and "join to create" rooms ---------- */
  const VOICE = ChannelType.GuildVoice;
  const roomCooldown = new Map();
  async function createRoom(guild, member, hub) {
    const name = `🔊│${member.displayName || member.user?.username || "vocal"}`.slice(0, 100);
    const room = await guild.channels.create({
      name,
      type: VOICE,
      parent: hub.parentId || undefined,
      permissionOverwrites: [{ id: member.id, allow: [P.ViewChannel, P.Connect, P.Speak, P.ManageChannels, P.MoveMembers] }],
      reason: "voice room",
    });
    db.voc.rooms[room.id] = { owner: member.id, at: Date.now() };
    save();
    return room;
  }
  async function onVoice(oldState, newState) {
    const guild = newState.guild || oldState.guild;
    const member = newState.member || oldState.member;
    if (!guild || !member || member.user?.bot) return;
    if (newState.channelId && newState.channelId !== oldState.channelId && db.voc.hubs.includes(newState.channelId)) {
      const now = Date.now();
      if (now - (roomCooldown.get(member.id) || 0) < 8000) return; // no flood of rooms
      roomCooldown.set(member.id, now);
      const hub = newState.channel || (await guild.channels.fetch(newState.channelId).catch(() => null));
      if (!hub) return;
      let room = null;
      try {
        room = await createRoom(guild, member, hub);
        await member.voice.setChannel(room, "voice room");
        await Promise.resolve(room.send?.({ content: `<@${member.id}>`, ...roomPanel(room, member.id), allowedMentions: { users: [member.id] } })).catch(() => {});
      } catch (error) {
        console.error("⚠️ Voice room error:", error?.message || error);
        if (room) {
          delete db.voc.rooms[room.id];
          await room.delete("voice room failed").catch(() => {});
          save();
        }
      }
    }
    if (oldState.channelId && oldState.channelId !== newState.channelId && db.voc.rooms[oldState.channelId]) {
      const room = oldState.channel || (await guild.channels.fetch(oldState.channelId).catch(() => null));
      if (room && room.members?.size === 0) {
        delete db.voc.rooms[room.id];
        save();
        await room.delete("empty voice room").catch(() => {});
      }
    }
  }
  /* Forgets rooms and hubs that no longer exist and removes rooms that stayed empty. */
  async function tickVoc() {
    for (const [id, room] of Object.entries(db.voc.rooms)) {
      const channel = await Promise.resolve(client?.channels?.fetch?.(id)).catch(() => null);
      if (!channel) {
        delete db.voc.rooms[id];
        save();
      } else if (channel.members?.size === 0 && Date.now() - room.at > 30_000) {
        delete db.voc.rooms[id];
        save();
        await channel.delete("empty voice room").catch(() => {});
      }
    }
    for (const id of [...db.voc.hubs]) {
      const channel = await Promise.resolve(client?.channels?.fetch?.(id)).catch(() => null);
      if (!channel) {
        db.voc.hubs = db.voc.hubs.filter((h) => h !== id);
        save();
      }
    }
  }
  /* The voice room of the member, when it is one of the bot's rooms and they own it (or manage channels). */
  /* The control panel posted in the chat of a voice room: only its owner (or staff) can use it. */
  function roomPanel(room, ownerId) {
    const r = db.voc.rooms[room.id] || {};
    const state = [r.locked ? t("🔒 Fermé", "🔒 Closed") : t("🔓 Ouvert", "🔓 Open"), r.hidden ? t("🙈 Caché", "🙈 Hidden") : t("👁️ Visible", "👁️ Visible"), room.userLimit ? `👥 ${room.userLimit} ${t("places", "seats")}` : t("👥 Illimité", "👥 Unlimited")].join("  ·  ");
    const e = embed(0x5865f2)
      .setTitle(t("🎛️  Ton vocal", "🎛️  Your voice room"))
      .setDescription(t(`Propriétaire : <@${ownerId}>\nGère ton vocal avec les boutons ci-dessous.\n\n${state}`, `Owner: <@${ownerId}>\nManage your voice room with the buttons below.\n\n${state}`))
      .setFooter({ text: t("Le vocal est supprimé quand il est vide.", "The room is deleted when it is empty.") });
    const b = (id, label, emoji, style = ButtonStyle.Secondary) => new ButtonBuilder().setCustomId(`tl:vr:${id}`).setLabel(label).setEmoji(emoji).setStyle(style);
    return {
      embeds: [e],
      components: [
        new ActionRowBuilder().addComponents(
          b("rename", t("Renommer", "Rename"), "✏️"),
          b("limit", t("Places", "Seats"), "👥"),
          r.locked ? b("unlock", t("Ouvrir", "Open"), "🔓", ButtonStyle.Success) : b("lock", t("Fermer", "Close"), "🔒", ButtonStyle.Danger),
          r.hidden ? b("show", t("Afficher", "Show"), "👁️", ButtonStyle.Success) : b("hide", t("Cacher", "Hide"), "🙈"),
          b("claim", t("Récupérer", "Claim"), "👑", ButtonStyle.Primary)
        ),
      ],
      allowedMentions: { parse: [] },
    };
  }
  async function roomButton(i, action) {
    const room = db.voc.rooms[i.channelId];
    if (!room) return reply(i, no(t("Ce n'est pas un vocal créé avec « ➕ Créer ton vocal ».", "This is not a room made with \"➕ Create your voice\".")));
    const channel = i.channel;
    const staff = Boolean(i.member?.permissions?.has?.(P.ManageChannels));
    if (action === "claim") {
      if (room.owner === i.user.id) return reply(i, no(t("C'est déjà ton vocal.", "It is already your room.")));
      const ownerHere = channel?.members?.has?.(room.owner);
      if (ownerHere && !staff) return reply(i, no(t("Le propriétaire est encore dans le vocal.", "The owner is still in the room.")));
      if (i.member?.voice?.channelId !== channel.id && !staff) return reply(i, no(t("Rejoins le vocal pour le récupérer.", "Join the room to claim it.")));
      await channel.permissionOverwrites.edit(i.user.id, { ViewChannel: true, Connect: true, Speak: true, ManageChannels: true, MoveMembers: true }).catch(() => {});
      await channel.permissionOverwrites.delete?.(room.owner).catch(() => {});
      room.owner = i.user.id;
      save();
      return i.update(roomPanel(channel, room.owner));
    }
    if (room.owner !== i.user.id && !staff) return reply(i, no(t("Seul le propriétaire du vocal peut faire ça.", "Only the owner of the room can do that.")));
    if (action === "rename" || action === "limit") {
      const modal = new ModalBuilder().setCustomId(`tl:vrm:${action}`).setTitle(action === "rename" ? t("Renommer le vocal", "Rename the room") : t("Nombre de places", "Number of seats"));
      const input = action === "rename"
        ? new TextInputBuilder().setCustomId("v").setLabel(t("Nouveau nom", "New name")).setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(80).setValue(String(channel.name || "").replace(/^🔊│/, "").slice(0, 80))
        : new TextInputBuilder().setCustomId("v").setLabel(t("Places (0 = illimité, max 99)", "Seats (0 = unlimited, max 99)")).setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(2).setValue(String(channel.userLimit || 0));
      modal.addComponents(new ActionRowBuilder().addComponents(input));
      return i.showModal(modal);
    }
    const everyone = i.guild.roles.everyone.id;
    try {
      if (action === "lock" || action === "unlock") {
        await channel.permissionOverwrites.edit(everyone, { Connect: action === "lock" ? false : null });
        room.locked = action === "lock";
      }
      if (action === "hide" || action === "show") {
        await channel.permissionOverwrites.edit(everyone, { ViewChannel: action === "hide" ? false : null });
        room.hidden = action === "hide";
      }
    } catch {
      return reply(i, no(t("Je n'ai pas pu modifier ce vocal.", "I could not change this voice room.")));
    }
    save();
    return i.update(roomPanel(channel, room.owner));
  }
  async function roomModal(i, action) {
    const room = db.voc.rooms[i.channelId];
    if (!room) return reply(i, no(t("Ce vocal n'existe plus.", "This room no longer exists.")));
    if (room.owner !== i.user.id && !i.member?.permissions?.has?.(P.ManageChannels)) return reply(i, no(t("Seul le propriétaire du vocal peut faire ça.", "Only the owner of the room can do that.")));
    const value = String(i.fields.getTextInputValue("v") || "").trim();
    try {
      if (action === "rename") {
        if (!value) return reply(i, no(t("Écris un nom.", "Write a name.")));
        await i.channel.setName(`🔊│${value}`.slice(0, 100));
      } else {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 0 || n > 99) return reply(i, no(t("Écris un nombre entre 0 et 99.", "Write a number from 0 to 99.")));
        await i.channel.setUserLimit(n);
      }
    } catch {
      return reply(i, no(t("Je n'ai pas pu modifier ce vocal (Discord limite les renommages à 2 toutes les 10 minutes).", "I could not change this room (Discord allows 2 renames every 10 minutes).")));
    }
    if (i.isFromMessage?.()) return i.update(roomPanel(i.channel, room.owner));
    return reply(i, ok(t("C'est fait.", "Done.")));
  }
  H.vocadmin = (i) => H.voc(i);
  H.voc = async (i) => {
    const sub = i.options.getSubcommand();
    if (sub === "create" || sub === "hub") {
      if (need_perm(i, P.ManageChannels)) return;
      const parent = i.channel?.parentId || undefined;
      try {
        if (sub === "hub") {
          const hub = await i.guild.channels.create({ name: t("➕│Créer ton vocal", "➕│Create your voice"), type: VOICE, parent, reason: "voice hub" });
          db.voc.hubs.push(hub.id);
          save(true);
          return reply(i, ok(t(`<#${hub.id}> est prêt : en le rejoignant, chacun obtient son propre vocal (supprimé quand il est vide).`, `<#${hub.id}> is ready: joining it gives everyone their own voice room (deleted when empty).`)));
        }
        const priv = i.options.getBoolean("prive");
        const count = i.options.getInteger("nombre") || 1;
        if (count > 1) await i.deferReply({ flags: ephemeral });
        const made = [];
        try {
          for (let n = 1; n <= count; n++) {
            const base = i.options.getString("nom");
            const channel = await i.guild.channels.create({
              name: `🔊│${count > 1 ? `${base} ${n}` : base}`.slice(0, 100),
              type: VOICE,
              parent,
              userLimit: i.options.getInteger("limite") || 0,
              permissionOverwrites: priv ? [{ id: i.guild.roles.everyone.id, deny: [P.Connect] }, { id: i.user.id, allow: [P.Connect, P.ViewChannel] }] : [],
              reason: `voc create: ${i.user.username}`,
            });
            made.push(channel);
          }
        } catch (error) {
          console.error("⚠️ Voc error:", error?.message || error);
          const text = made.length
            ? t(`Je n'en ai créé que ${made.length} sur ${count} : ${made.map((c) => `<#${c.id}>`).join(" ")} (il me faut « Gérer les salons »).`, `I only created ${made.length} of ${count}: ${made.map((c) => `<#${c.id}>`).join(" ")} (I need Manage Channels).`)
            : t("Je n'ai pas pu le créer (il me faut « Gérer les salons »).", "I could not create it (I need Manage Channels).");
          return count > 1 ? i.editReply(no(text)) : reply(i, no(text));
        }
        const list = made.map((c) => `<#${c.id}>`).join(" ");
        const doneText = ok(count > 1 ? t(`${count} vocaux créés : ${list}${priv ? " (privés)" : ""}.`, `${count} voice channels created: ${list}${priv ? " (private)" : ""}.`) : t(`Vocal créé : ${list}${priv ? " (privé)" : ""}.`, `Voice channel created: ${list}${priv ? " (private)" : ""}.`));
        return count > 1 ? i.editReply(doneText) : reply(i, doneText);
      } catch (error) {
        console.error("⚠️ Voc error:", error?.message || error);
        return reply(i, no(t("Je n'ai pas pu le créer (il me faut « Gérer les salons »).", "I could not create it (I need Manage Channels).")));
      }
    }
  };

  /* ---------- lock / unlock a channel ---------- */
  const SEND = P.SendMessages;
  async function lockChannel(guild, channel, by, reason, ms) {
    const everyone = guild.roles.everyone;
    const current = channel.permissionOverwrites.cache?.get?.(everyone.id);
    const prev = current?.allow?.has?.(SEND) ? true : current?.deny?.has?.(SEND) ? false : null;
    await channel.permissionOverwrites.edit(everyone.id, { SendMessages: false, SendMessagesInThreads: false, AddReactions: false }, { reason: `lock: ${by}` });
    db.locks[channel.id] = { prev, until: ms ? Date.now() + ms : 0 };
    save(true);
  }
  async function unlockChannel(guild, channel, why) {
    const lock = db.locks[channel.id];
    await channel.permissionOverwrites.edit(guild.roles.everyone.id, { SendMessages: lock?.prev ?? null, SendMessagesInThreads: null, AddReactions: null }, { reason: `unlock: ${why}` });
    delete db.locks[channel.id];
    save(true);
  }
  H.lock = async (i) => {
    if (need_perm(i, P.ManageChannels)) return;
    const channel = i.options.getChannel("salon") || i.channel;
    if (String(channel.topic || "").startsWith("mm-ticket:")) return reply(i, no(t("Impossible sur un ticket middleman : utilise « Appeler le staff » dans le ticket.", "Not possible on a middleman ticket: use \"Call staff\" in the ticket.")));
    if (db.locks[channel.id]) return reply(i, no(t("Ce salon est déjà verrouillé. `/unlock` pour le rouvrir.", "This channel is already locked. `/unlock` to open it.")));
    const raw = i.options.getString("duree");
    const ms = raw ? parseDuration(raw) : 0;
    if (raw && (!ms || ms > 30 * 86_400_000)) return reply(i, no(t("Durée invalide (ex : 10m, 2h, 1j).", "Invalid duration (e.g. 10m, 2h, 1d).")));
    const reason = i.options.getString("raison") || t("Aucune raison", "No reason");
    try {
      await lockChannel(i.guild, channel, i.user.username, reason, ms);
    } catch {
      return reply(i, no(t("Je n'ai pas pu verrouiller (il me faut « Gérer les salons »).", "I could not lock it (I need Manage Channels).")));
    }
    await log(i.guild, `🔒 **Lock** <#${channel.id}>  ·  ${t("par", "by")} ${i.user}  ·  ${reason}${ms ? `  ·  ${fmtDuration(ms)}` : ""}`, 0xed4245);
    return reply(i, ok(t(`<#${channel.id}> est verrouillé${ms ? ` pendant ${fmtDuration(ms)}` : ""}.`, `<#${channel.id}> is locked${ms ? ` for ${fmtDuration(ms)}` : ""}.`)));
  };
  H.unlock = async (i) => {
    if (need_perm(i, P.ManageChannels)) return;
    const channel = i.options.getChannel("salon") || i.channel;
    if (!db.locks[channel.id]) return reply(i, no(t("Ce salon n'a pas été verrouillé par le bot.", "This channel was not locked by the bot.")));
    try {
      await unlockChannel(i.guild, channel, i.user.username);
    } catch {
      return reply(i, no(t("Je n'ai pas pu déverrouiller (il me faut « Gérer les salons »).", "I could not unlock it (I need Manage Channels).")));
    }
    await log(i.guild, `🔓 **Unlock** <#${channel.id}>  ·  ${t("par", "by")} ${i.user}`, 0x2ecc71);
    return reply(i, ok(t(`<#${channel.id}> est déverrouillé.`, `<#${channel.id}> is unlocked.`)));
  };
  /* Locks with a duration open again by themselves. */
  async function tickLocks() {
    const now = Date.now();
    for (const [id, lock] of Object.entries(db.locks)) {
      if (!lock.until || lock.until > now) continue;
      const channel = await Promise.resolve(client?.channels?.fetch?.(id)).catch(() => null);
      if (!channel?.guild) {
        delete db.locks[id]; // the channel is gone
        save();
        continue;
      }
      try {
        await unlockChannel(channel.guild, channel, "timer");
          } catch (error) {
        console.error("⚠️ Auto unlock failed:", error?.message || error);
        lock.until = now + 5 * 60_000; // try again in 5 minutes
      }
    }
  }

  H.clear = async (i) => {
    if (need_perm(i, P.ManageMessages)) return;
    const n = i.options.getInteger("nombre");
    const user = i.options.getUser("membre");
    await i.deferReply({ flags: ephemeral });
    try {
      let count;
      if (user) {
        const messages = await i.channel.messages.fetch({ limit: 100 });
        const mine = [...messages.filter((m) => m.author.id === user.id).values()].slice(0, n);
        count = (await i.channel.bulkDelete(mine, true)).size;
      } else {
        count = (await i.channel.bulkDelete(n, true)).size;
      }
      await log(i.guild, `🧹 **Clear** ${count} ${t("messages dans", "messages in")} <#${i.channelId}>  ·  ${t("par", "by")} ${i.user}`);
      return i.editReply(ok(t(`${count} message(s) supprimé(s). (les messages de plus de 14 jours ne peuvent pas l'être)`, `${count} message(s) deleted. (messages older than 14 days cannot be)`)));
    } catch {
      return i.editReply(no(t("Je n'ai pas pu supprimer (permission « Gérer les messages » manquante ?).", "I could not delete (missing Manage Messages?).")));
    }
  };

  /* welcome */
  const fill = (text, member) => String(text).replace(/\{user\}/g, `<@${member.id}>`).replace(/\{server\}/g, member.guild?.name || "").replace(/\{count\}/g, String(member.guild?.memberCount ?? ""));
  H.welcome = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    const w = db.cfg.welcome;
    const sub = i.options.getSubcommand();
    if (sub === "channel") {
      w.channelId = i.channelId;
      if (!w.message) w.message = t("Bienvenue {user} sur **{server}** ! Nous sommes {count}.", "Welcome {user} to **{server}**! We are {count}.");
      save();
      return reply(i, ok(t("Les messages de bienvenue arriveront ici.", "Welcome messages will go here.")));
    }
    if (sub === "message") {
      w.message = i.options.getString("texte");
      db.setup.autoWelcome = false;
      save();
      return reply(i, ok(t("Message de bienvenue enregistré.", "Welcome message saved.")));
    }
    if (sub === "leave") {
      const text = i.options.getString("texte");
      const channel = i.options.getChannel?.("salon");
      if (text) w.leave = text;
      if (!w.leave) w.leave = t("{user} a quitté {server}.", "{user} left {server}.");
      w.leaveChannelId = channel?.id || i.channelId;
      save();
      return reply(i, ok(t(`Les au revoir arriveront dans <#${w.leaveChannelId}>, séparés de la bienvenue.`, `Goodbyes will go to <#${w.leaveChannelId}>, separate from the welcome.`)));
    }
    if (sub === "autorole") {
      const role = i.options.getRole("role");
      w.autorole = role?.id || "";
      save();
      return reply(i, ok(role ? t(`Les nouveaux recevront ${role}.`, `New members will get ${role}.`) : t("Plus de rôle automatique.", "No more auto role.")));
    }
    if (sub === "off") {
      db.cfg.welcome = { ...defaults().cfg.welcome };
      save();
      return reply(i, ok(t("Bienvenue coupé.", "Welcome turned off.")));
    }
    if (sub === "test") {
      const leave = i.options.getString("type") === "aurevoir";
      const text = leave ? w.leave : w.message;
      if (!text) return reply(i, no(leave ? t("Aucun message d'au revoir. Utilise `/welcome leave`.", "No goodbye message. Use `/welcome leave`.") : t("Aucun message. Utilise `/welcome channel`.", "No message. Use `/welcome channel`.")));
      await i.deferReply({ flags: ephemeral });
      if (leave ? w.leaveCard === false : w.card === false) return i.editReply({ content: fill(text, i.member) });
      const card = await welcomeCard(i.member, false, leave ? "leave" : "join");
      return i.editReply({ content: fill(text, i.member), embeds: [embed(accentNum() ?? (leave ? 0x95a5a6 : 0xff8a3d)).setImage(card.url)], files: [card.file] });
    }
    if (sub === "fond") {
      const which = i.options.getString("pour") || "bienvenue";
      const keys = which === "les2" ? ["join", "leave"] : [which === "aurevoir" ? "leave" : "join"];
      if (i.options.getBoolean("retirer")) {
        for (const k of keys) w[k === "leave" ? "leaveBg" : "bg"] = "";
        save();
        return reply(i, ok(t("Fond retiré : le dégradé coloré revient.", "Background removed: the colour gradient is back.")));
      }
      const file = i.options.getAttachment("image");
      const link = file?.url || String(i.options.getString("lien") || "").trim();
      if (!link) return reply(i, no(t("Ajoute une image (option `image`) ou un lien (option `lien`).", "Add a picture (`image` option) or a link (`lien` option).")));
      await i.deferReply({ flags: ephemeral });
      const png = await fetchPng(link);
      if (!png) return i.editReply(no(t("Je n'arrive pas à lire cette image. Essaie une image PNG ou JPG classique, de moins de 10 Mo.", "I cannot read this picture. Try a normal PNG or JPG under 10 MB.")));
      try {
        for (const k of keys) saveCardBackground(k, png);
      } catch {
        return i.editReply(no(t("Cette image n'est pas lisible.", "This picture cannot be read.")));
      }
      const card = await welcomeCard(i.member, false, keys[0]);
      return i.editReply({ content: ok(t("Fond enregistré ! Voilà le rendu :", "Background saved! Here is how it looks:")), embeds: [embed(accentNum() ?? 0xff8a3d).setImage(card.url)], files: [card.file] });
    }
    if (sub === "style") {
      // a colour: "#abc123", "abc123", or "défaut" / "aucune" to go back to the default one
      const colours = [["couleur", "color"], ["couleur2", "color2"], ["couleur_titre", "titleColor"], ["couleur_texte", "textColor"]];
      for (const [opt, key] of colours) {
        const v = i.options.getString(opt);
        if (v === null) continue;
        const c = String(v).trim().toLowerCase();
        if (["", "défaut", "defaut", "aucune", "aucun", "none", "default", "-"].includes(c)) w[key] = "";
        else if (/^#?[0-9a-f]{6}$/i.test(c)) w[key] = `#${c.replace("#", "")}`;
        else return reply(i, no(t(`Couleur invalide pour \`${opt}\` : mets un code comme \`#8f63ff\`, ou \`défaut\`. Tu peux trouver des codes sur Google en cherchant « color picker ».`, `Invalid colour for \`${opt}\`: use a code like \`#8f63ff\`, or \`défaut\`.`)));
      }
      const title = i.options.getString("titre"), leaveTitle = i.options.getString("titre_aurevoir");
      if (title !== null) w.title = String(title).trim().slice(0, 24);
      if (leaveTitle !== null) w.leaveTitle = String(leaveTitle).trim().slice(0, 24);
      for (const [opt, key] of [["image", "card"], ["image_aurevoir", "leaveCard"], ["confettis", "confetti"], ["etoiles", "sparkles"]]) {
        const v = i.options.getBoolean(opt);
        if (v !== null) w[key] = v;
      }
      save();
      await i.deferReply({ flags: ephemeral });
      const yes = (v) => (v !== false ? t("oui", "yes") : t("non", "no"));
      const summary = t(`Style enregistré : titre **${w.title || "BIENVENUE"}** · au revoir **${w.leaveTitle || "AU REVOIR"}** · couleurs **${w.color || "défaut"}** / **${w.color2 || w.color || "défaut"}** · titre **${w.titleColor || "défaut"}** · texte **${w.textColor || "blanc"}** · confettis **${yes(w.confetti)}** · étoiles **${yes(w.sparkles)}**`, `Style saved: title **${w.title || "WELCOME"}** · colours **${w.color || "default"}** / **${w.color2 || w.color || "default"}** · title **${w.titleColor || "default"}** · text **${w.textColor || "white"}** · confetti **${yes(w.confetti)}** · sparkles **${yes(w.sparkles)}**`);
      const card = await welcomeCard(i.member, false, "join").catch(() => null);
      return i.editReply(card ? { content: ok(summary), embeds: [embed(accentNum() ?? 0xff8a3d).setImage(card.url)], files: [card.file] } : { content: ok(summary) });
    }
  };
  const recentJoins = [];
  async function onJoin(member) {
    const w = db.cfg.welcome;
    const joinedAt = Date.now();
    while (recentJoins.length && joinedAt - recentJoins[0] > 10_000) recentJoins.shift();
    recentJoins.push(joinedAt);
    const sec = db.cfg.security;
    if (sec.antiRaid) {
      const now = Date.now();
      joins.push(now);
      while (joins.length && now - joins[0] > 10_000) joins.shift();
      if (joins.length >= 5) {
        if (!raidUntil || now > raidUntil) await log(member.guild, t("🚨 **Raid probable** : 5 arrivées en 10 secondes. Les nouveaux sont mis en sourdine 10 min pendant 2 minutes.", "🚨 **Likely raid**: 5 joins in 10 seconds. New members are timed out 10 min for 2 minutes."), 0xed4245);
        raidUntil = now + 120_000;
      }
      if (raidUntil && now < raidUntil) await member.timeout(600_000, "anti-raid").catch(() => {});
    }
    // the role of the rules is earned with the button, never given on join (it would skip the rules)
    if (w.autorole && !(db.cfg.rules.on && w.autorole === db.cfg.rules.roleId)) await member.roles.add(w.autorole, "auto role").catch(() => {});
    if (w.channelId && w.message) {
      const channel = await member.guild.channels.fetch(w.channelId).catch(() => null);
      if (channel?.isTextBased?.()) {
        const body = { content: fill(w.message, member), allowedMentions: { users: [member.id] } };
        if (w.card !== false)
          try {
            const card = await welcomeCard(member);
            body.embeds = [embed(accentNum() ?? 0xff8a3d).setImage(card.url)];
            body.files = [card.file];
          } catch (error) {
            console.error("⚠️ Welcome picture failed:", error?.message || error);
          }
        await channel.send(body).catch(() => {});
      }
    }
    await log(member.guild, `📥 ${member.user} ${t("a rejoint", "joined")}  ·  ${t("compte créé", "account created")} <t:${Math.floor(member.user.createdTimestamp / 1000)}:R>`, 0x2ecc71);
  }
  async function onLeave(member) {
    const w = db.cfg.welcome;
    const target = w.leaveChannelId || w.channelId;
    if (target && w.leave) {
      const channel = await member.guild.channels.fetch(target).catch(() => null);
      if (channel?.isTextBased?.()) {
        const body = { content: fill(w.leave, member), allowedMentions: { parse: [] } };
        if (w.leaveCard !== false && member.user)
          try {
            const card = await welcomeCard(member, false, "leave");
            body.embeds = [embed(accentNum() ?? 0x95a5a6).setImage(card.url)];
            body.files = [card.file];
          } catch (error) {
            console.error("⚠️ Goodbye picture failed:", error?.message || error);
          }
        await channel.send(body).catch(() => {});
      }
    }
    await log(member.guild, `📤 ${member.user ? `${member.user.username}` : member.id} ${t("a quitté", "left")}`, 0xe67e22);
  }
  const joins = [];
  let raidUntil = 0;

  /* role panel */
  H.rolepanel = async (i) => {
    if (need_perm(i, P.ManageRoles)) return;
    const roles = [];
    for (let n = 1; n <= 5; n++) {
      const r = i.options.getRole(`role${n}`);
      if (r && !roles.some((x) => x.id === r.id)) roles.push(r);
    }
    const me = i.guild.members.me;
    const bad = roles.find((r) => r.managed || r.id === i.guild.id || (me && me.roles.highest.comparePositionTo(r) <= 0));
    if (bad) return reply(i, no(t(`Je ne peux pas donner ${bad} (rôle géré ou au-dessus du mien).`, `I cannot give ${bad} (managed or above mine).`)));
    const row = new ActionRowBuilder().addComponents(roles.map((r) => new ButtonBuilder().setCustomId(`tl:rr:${r.id}`).setLabel(r.name.slice(0, 80)).setStyle(ButtonStyle.Secondary)));
    await i.channel.send({ embeds: [embed().setTitle(i.options.getString("titre")).setDescription(t("Appuie sur un bouton pour prendre ou retirer un rôle.", "Press a button to take or drop a role."))], components: [row] });
    return reply(i, ok(t("Panneau posté.", "Panel posted.")));
  };
  async function roleButton(i, roleId) {
    const role = i.guild.roles.cache.get(roleId);
    if (!role) return reply(i, no(t("Ce rôle n'existe plus.", "This role no longer exists.")));
    const has = i.member.roles.cache.has(roleId);
    try {
      if (has) await i.member.roles.remove(roleId, "role panel");
      else await i.member.roles.add(roleId, "role panel");
    } catch {
      return reply(i, no(t("Je n'ai pas pu changer ce rôle (mon rôle est trop bas ?).", "I could not change this role (my role too low?).")));
    }
    return reply(i, has ? ok(t(`Rôle ${role.name} retiré.`, `Role ${role.name} removed.`)) : ok(t(`Rôle ${role.name} ajouté.`, `Role ${role.name} added.`)));
  }

  /* polls */
  const pollEmbed = (poll) => {
    const total = Object.keys(poll.votes).length;
    const lines = poll.options.map((o, n) => {
      const c = Object.values(poll.votes).filter((v) => v === n).length;
      return `**${n + 1}. ${o}**\n${bar(c, Math.max(1, total), 10)} ${c} (${total ? Math.round((c / total) * 100) : 0}%)`;
    });
    return embed(0x3498db).setTitle(`📊 ${poll.question}`).setDescription(lines.join("\n\n")).setFooter({ text: t(`${total} vote(s)`, `${total} vote(s)`) });
  };
  H.poll = async (i) => {
    const options = [];
    for (let n = 1; n <= 5; n++) {
      const o = i.options.getString(`choix${n}`);
      if (o) options.push(o);
    }
    const poll = { question: i.options.getString("question"), options, votes: {} };
    const row = new ActionRowBuilder().addComponents(options.map((o, n) => new ButtonBuilder().setCustomId(`tl:poll:${n}`).setLabel(`${n + 1}. ${o}`.slice(0, 80)).setStyle(ButtonStyle.Primary)));
    await i.reply({ embeds: [pollEmbed(poll)], components: [row] });
    const message = await i.fetchReply();
    db.polls[message.id] = poll;
    save();
  };
  async function pollVote(i, index) {
    const poll = db.polls[i.message.id];
    if (!poll || !poll.options[index]) return reply(i, no(t("Ce sondage n'existe plus.", "This poll no longer exists.")));
    if (poll.votes[i.user.id] === index) delete poll.votes[i.user.id];
    else poll.votes[i.user.id] = index;
    save();
    return i.update({ embeds: [pollEmbed(poll)] });
  }

  /* giveaways */
  const gwWord = () => ({ title: "GIVEAWAY", winnersOne: t("GAGNANT", "WINNER"), winnersMany: t("GAGNANTS", "WINNERS"), noWinner: t("PAS DE GAGNANT", "NO WINNER"), entries: t("PARTICIPANTS", "ENTRIES"), by: t("par", "by") });
  /* The giveaway message: a live countdown, the host, the number of entries (changes with every click). */
  const gwEmbed = (g, ended = false, winners = [], withImage = true) => {
    const end = Math.floor(g.endsAt / 1000);
    const e = embed(ended ? 0x747f8d : 0xf1c40f).setTitle(`🎉  ${g.prize}`);
    if (!ended) {
      e.setDescription(t("Appuie sur **🎉 Participer** pour tenter ta chance !", "Press **🎉 Join** to try your luck!"))
        .addFields(
          { name: `⏰  ${t("Fin", "Ends")}`, value: `<t:${end}:R>\n<t:${end}:f>`, inline: true },
          { name: `🏆  ${t("Gagnants", "Winners")}`, value: `**${g.winners}**`, inline: true },
          { name: `👥  ${t("Participants", "Entries")}`, value: `**${g.entries.length}**`, inline: true },
          ...(g.host ? [{ name: `👑  ${t("Organisé par", "Hosted by")}`, value: `<@${g.host}>`, inline: true }] : [])
        )
        .setTimestamp(g.endsAt)
        .setFooter({ text: t("Se termine", "Ends") });
      if (withImage) e.setImage("attachment://giveaway.gif");
    } else {
      e.setDescription(winners.length ? t(`🏆  **${winners.length > 1 ? "Gagnants" : "Gagnant"} :** ${winners.map((w) => `<@${w}>`).join(", ")}`, `🏆  **${winners.length > 1 ? "Winners" : "Winner"}:** ${winners.map((w) => `<@${w}>`).join(", ")}`) : t("Personne n'a participé.", "Nobody joined."))
        .addFields({ name: `👥  ${t("Participants", "Entries")}`, value: `**${g.entries.length}**`, inline: true }, ...(g.host ? [{ name: `👑  ${t("Organisé par", "Hosted by")}`, value: `<@${g.host}>`, inline: true }] : []))
        .setFooter({ text: t("Terminé", "Ended") })
        .setTimestamp(g.endsAt);
      if (withImage) e.setImage("attachment://giveaway-end.png");
    }
    return e;
  };
  const gwRow = (g, ended = false) =>
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("tl:gw").setLabel(ended ? t("Terminé", "Ended") : `${t("Participer", "Join")} (${g.entries.length})`).setEmoji("🎉").setStyle(ended ? ButtonStyle.Secondary : ButtonStyle.Success).setDisabled(ended),
      new ButtonBuilder().setCustomId("tl:gwlist").setLabel(t("Participants", "Entries")).setEmoji("👥").setStyle(ButtonStyle.Secondary)
    );
  const draw = (g) => {
    const pool = [...g.entries];
    const out = [];
    while (pool.length && out.length < g.winners) out.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
    return out;
  };
  async function endGiveaway(messageId, announce = true) {
    const g = db.giveaways[messageId];
    if (!g) return false;
    const channel = await client.channels.fetch(g.channelId).catch(() => null);
    const winners = draw(g);
    g.ended = true;
    g.lastWinners = winners;
    save();
    const message = await channel?.messages?.fetch?.(messageId).catch(() => null);
    if (message) {
      let card = null;
      try {
        const named = await Promise.all(
          winners.slice(0, 3).map(async (id, n) => {
            const m = await channel.guild?.members?.fetch?.(id).catch(() => null);
            return { name: m?.displayName || m?.user?.username || t("Membre", "Member"), avatar: n === 0 && m ? await loadAvatar(m) : null };
          })
        );
        card = picture("giveaway-end.png", gfx.giveawayEnd({ prize: g.prize, winners: winners.map((id, n) => named[n] || { name: "…", avatar: null }), count: g.entries.length, label: gwWord() }));
      } catch (error) {
        console.error("⚠️ Giveaway card failed:", error?.message || error);
      }
      // the animated banner is replaced by the card of the end, and the button is switched off
      await message.edit({ embeds: [gwEmbed(g, true, winners, Boolean(card))], components: [gwRow(g, true)], ...(card ? { files: [card.file], attachments: [] } : { attachments: [] }) }).catch(() => {});
    }
    if (announce && channel?.isTextBased?.()) {
      await channel.send({ content: winners.length ? t(`🎉 Bravo ${winners.map((w) => `<@${w}>`).join(", ")} ! Vous gagnez **${g.prize}** !`, `🎉 Congrats ${winners.map((w) => `<@${w}>`).join(", ")}! You win **${g.prize}**!`) : t(`Concours **${g.prize}** terminé : aucun participant.`, `Giveaway **${g.prize}** ended: nobody joined.`), allowedMentions: { users: winners } }).catch(() => {});
    }
    return true;
  }
  H.giveaway = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    const sub = i.options.getSubcommand();
    if (sub === "start") {
      const ms = parseDuration(i.options.getString("duree"));
      if (!ms || ms < 10_000 || ms > 30 * 86_400_000) return reply(i, no(t("Durée invalide (ex : 10m, 2h, 1j).", "Invalid duration (e.g. 10m, 2h, 1d).")));
      const g = { channelId: i.channelId, prize: i.options.getString("lot"), winners: i.options.getInteger("gagnants") || 1, endsAt: Date.now() + ms, entries: [], ended: false, host: i.user.id };
      await i.deferReply(); // the animated banner takes about a second to draw
      let card = null;
      try {
        card = picture("giveaway.gif", gfx.giveawayAnimated({ prize: g.prize, winners: g.winners, host: i.member?.displayName || i.user.username, label: gwWord() }));
      } catch (error) {
        console.error("⚠️ Giveaway banner failed:", error?.message || error);
      }
      await i.editReply({ embeds: [gwEmbed(g, false, [], Boolean(card))], components: [gwRow(g)], ...(card ? { files: [card.file] } : {}) });
      const message = await i.fetchReply();
      db.giveaways[message.id] = g;
      save();
      return;
    }
    const id = i.options.getString("message_id").trim();
    const g = db.giveaways[id];
    if (!g) return reply(i, no(t("Concours introuvable.", "Giveaway not found.")));
    if (sub === "end") {
      if (g.ended) return reply(i, no(t("Déjà terminé. Utilise `/giveaway reroll`.", "Already ended. Use `/giveaway reroll`.")));
      await endGiveaway(id);
      return reply(i, ok(t("Concours terminé.", "Giveaway ended.")));
    }
    if (sub === "reroll") {
      if (!g.ended) return reply(i, no(t("Le concours n'est pas terminé.", "The giveaway has not ended.")));
      const winners = draw(g);
      g.lastWinners = winners;
      save();
      return i.reply({ content: winners.length ? t(`🎉 Nouveau tirage : ${winners.map((w) => `<@${w}>`).join(", ")} gagne **${g.prize}** !`, `🎉 New draw: ${winners.map((w) => `<@${w}>`).join(", ")} wins **${g.prize}**!`) : no(t("Personne n'a participé.", "Nobody joined.")), allowedMentions: { users: winners } });
    }
  };
  async function giveawayJoin(i) {
    const g = db.giveaways[i.message.id];
    if (!g || g.ended) return reply(i, no(t("Ce concours est terminé.", "This giveaway has ended.")));
    if (g.entries.includes(i.user.id)) {
      g.entries = g.entries.filter((u) => u !== i.user.id);
      save();
      await i.update({ embeds: [gwEmbed(g)], components: [gwRow(g)] });
      return;
    }
    g.entries.push(i.user.id);
    save();
    return i.update({ embeds: [gwEmbed(g)], components: [gwRow(g)] });
  }
  /* "Entries": who is in, privately. */
  async function giveawayList(i) {
    const g = db.giveaways[i.message?.id];
    if (!g) return reply(i, no(t("Ce concours n'existe plus.", "This giveaway no longer exists.")));
    const shown = g.entries.slice(0, 40).map((id) => `<@${id}>`).join(" ");
    const more = g.entries.length > 40 ? `\n${t(`… et ${g.entries.length - 40} autres`, `… and ${g.entries.length - 40} more`)}` : "";
    return i.reply({
      flags: ephemeral,
      allowedMentions: { parse: [] },
      embeds: [embed(0xf1c40f).setTitle(`👥  ${t("Participants", "Entries")}  ·  ${g.entries.length}`).setDescription(g.entries.length ? `${shown}${more}` : t("Personne pour le moment. Sois le premier !", "Nobody yet. Be the first!"))],
    });
  }
  async function tickGiveaways() {
    const now = Date.now();
    for (const [id, g] of Object.entries(db.giveaways)) {
      if (!g.ended && g.endsAt <= now) await endGiveaway(id).catch((e) => console.error("⚠️ giveaway:", e?.message || e));
    }
    // forget old finished ones (30 days)
    for (const [id, g] of Object.entries(db.giveaways)) if (g.ended && now - g.endsAt > 30 * 86_400_000) delete db.giveaways[id];
  }

  /* suggestions */
  H.suggestions = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    db.cfg.suggest.channelId = i.channelId;
    save();
    return reply(i, ok(t("Les suggestions arriveront ici.", "Suggestions will go here.")));
  };
  H.suggest = async (i) => {
    const id = db.cfg.suggest.channelId;
    if (!id) return reply(i, no(t("Aucun salon de suggestions. Un admin doit utiliser `/suggestions` dans le salon voulu.", "No suggestions channel. An admin must use `/suggestions` in the right channel.")));
    const channel = await i.guild.channels.fetch(id).catch(() => null);
    if (!channel?.isTextBased?.()) return reply(i, no(t("Le salon des suggestions n'existe plus.", "The suggestions channel no longer exists.")));
    const m = await channel.send({ embeds: [embed(0x9b59b6).setAuthor({ name: i.user.username, iconURL: i.user.displayAvatarURL?.() }).setTitle(t("💡 Suggestion", "💡 Suggestion")).setDescription(i.options.getString("idee"))] });
    await m.react("👍").catch(() => {});
    await m.react("👎").catch(() => {});
    return reply(i, ok(t("Suggestion envoyée !", "Suggestion sent!")));
  };

  /* ---------- vouches: a review with stars for the person you traded with ---------- */
  const stars = (n) => "★".repeat(n) + "☆".repeat(5 - n);
  const vouchStats = (id) => {
    const list = db.vouches[id] || [];
    const avg = list.length ? list.reduce((a, v) => a + v.stars, 0) / list.length : 0;
    return { list, count: list.length, avg };
  };
  const vouchChannelId = () => db.cfg.vouch.channelId || db.setup.items.find((x) => x.key === "vouches")?.id || "";
  H.vouch = async (i) => {
    const target = i.options.getUser("membre");
    const note = i.options.getInteger("note");
    const text = String(i.options.getString("commentaire") || "").trim().slice(0, 500);
    const item = String(i.options.getString("objet") || "").trim().slice(0, 100);
    if (!target) return reply(i, no(t("Choisis la personne à vouch.", "Pick the person to vouch for.")));
    if (target.id === i.user.id) return reply(i, no(t("Tu ne peux pas te vouch toi-même.", "You cannot vouch for yourself.")));
    if (target.bot) return reply(i, no(t("On ne vouch pas un bot.", "You cannot vouch for a bot.")));
    // only middlemen can be vouched
    const allowed = vouchRoles(i.guild);
    if (!allowed.length && MM_ON) return reply(i, no(t("Aucun rôle middleman trouvé (aucun rôle avec « MM » dans son nom) : un admin doit faire `/vouchadmin role`.", "No middleman role found (no role with \"MM\" in its name): an admin must use `/vouchadmin role`.")));
    const targetMember = i.options.getMember?.("membre") || (await Promise.resolve(i.guild.members.fetch(target.id)).catch(() => null));
    if (allowed.length && !allowed.some((id) => targetMember?.roles?.cache?.has?.(id))) return reply(i, no(MM_ON ? t(`Tu ne peux vouch que les **middlemen**. <@${target.id}> n'en est pas un.`, `You can only vouch **middlemen**.`) : t(`<@${target.id}> ne peut pas recevoir de vouch : seuls ${allowed.map((id) => `<@&${id}>`).join(", ")} peuvent en recevoir.`, `You can only vouch **middlemen**. <@${target.id}> is not one.`)));
    if (!(note >= 1 && note <= 5)) return reply(i, no(t("La note va de 1 à 5.", "The rating goes from 1 to 5.")));
    if (text.length < 3) return reply(i, no(t("Écris un vrai commentaire (3 caractères minimum).", "Write a real comment (3 characters minimum).")));
    if (item.length < 2) return reply(i, no(t("Écris l'objet trade ou le service (ex : Middleman, Graphisme).", "Write the traded item or the service (e.g. Middleman, Design).")));
    const wait = Math.max(0, Number(db.cfg.vouch.cooldownH) || 0) * 3_600_000;
    const last = (db.vouches[target.id] || []).filter((v) => v.from === i.user.id).at(-1);
    if (last && wait && Date.now() - last.at < wait) {
      return reply(i, no(t(`Tu as déjà vouch <@${target.id}> récemment. Tu pourras recommencer <t:${Math.floor((last.at + wait) / 1000)}:R>.`, `You already vouched for <@${target.id}> recently. You can do it again <t:${Math.floor((last.at + wait) / 1000)}:R>.`)));
    }
    const channelId = vouchChannelId();
    const channel = channelId ? await Promise.resolve(i.guild.channels.fetch(channelId)).catch(() => null) : i.channel;
    if (!channel?.isTextBased?.() || !channel.send) return reply(i, no(t("Le salon des vouches n'existe plus. Un admin doit faire `/vouchadmin salon`.", "The vouch channel no longer exists. An admin must use `/vouchadmin salon`.")));
    const n = (db.vouchN || 0) + 1;
    const v = { n, from: i.user.id, stars: note, text, item, at: Date.now(), channelId: channel.id, msgId: "" };
    const after = vouchStats(target.id);
    const count = after.count + 1;
    const avg = (after.avg * after.count + note) / count;
    const e = embed(note >= 4 ? 0xf1c40f : note === 3 ? 0xe67e22 : 0xed4245)
      .setAuthor({ name: `${i.member?.displayName || i.user.username}`, iconURL: i.user.displayAvatarURL?.() || undefined })
      .setTitle(`⭐  Vouch #${n}`)
      .setDescription(`<@${i.user.id}> ➜ <@${target.id}>\n\n**${stars(note)}**  ${note}/5\n\n> ${text.replace(/\n/g, "\n> ")}`)
      .setThumbnail(target.displayAvatarURL?.() || null)
      .addFields({ name: t("📦 Objet / service", "📦 Item / service"), value: `**${item}**`, inline: true }, { name: t("📊 Total", "📊 Total"), inline: true, value: t(`**${count}** vouch(es) · moyenne **${avg.toFixed(1)}/5**`, `**${count}** vouch(es) · average **${avg.toFixed(1)}/5**`) })
      .setFooter({ text: t("Azari · /vouch pour laisser le tien", "Azari · /vouch to leave yours") });
    let message;
    try {
      message = await channel.send({ content: `<@${target.id}>`, embeds: [e], allowedMentions: { users: [target.id] } });
    } catch (error) {
      console.error("⚠️ Vouch could not be posted:", error?.message || error);
      return reply(i, no(t(`Je ne peux pas écrire dans <#${channel.id}>.`, `I cannot write in <#${channel.id}>.`)));
    }
    v.msgId = message?.id || "";
    db.vouchN = n;
    (db.vouches[target.id] ||= []).push(v);
    save(true);
    queueVouchPanel();
    if (channel.id === vouchChannelId()) await postSticky(channel).catch(() => {});
    await log(i.guild, `⭐ **Vouch #${n}**  ·  <@${i.user.id}> ➜ <@${target.id}>  ·  ${note}/5`, 0xf1c40f);
    return reply(i, ok(channel.id === i.channelId ? t(`Vouch #${n} envoyé pour <@${target.id}> !`, `Vouch #${n} sent for <@${target.id}>!`) : t(`Vouch #${n} envoyé pour <@${target.id}> dans <#${channel.id}> !`, `Vouch #${n} sent for <@${target.id}> in <#${channel.id}>!`)));
  };
  /* /vouches: someone's vouches, or the ranking */
  H.vouches = async (i) => {
    const sub = i.options.getSubcommand();
    if (sub === "top") {
      await i.deferReply();
      return i.editReply(await vouchPanelBody(i.guild));
    }
    const user = i.options.getUser("membre") || i.user;
    const list = db.vouches[user.id] || [];
    const st = vouchStats(user.id);
    const rank = vouchRanking().findIndex((r) => r.id === user.id) + 1;
    const last = list.slice(-5).reverse().map((v) => `**#${v.n}** ${stars(v.stars)} · <@${v.from}> · *${String(v.item || "").slice(0, 40)}*\n> ${String(v.text || "").slice(0, 120)}`);
    const e = embed(0xf1c40f)
      .setAuthor({ name: user.username, iconURL: user.displayAvatarURL?.() || undefined })
      .setTitle(t("⭐  Vouches", "⭐  Vouches"))
      .setDescription(list.length ? last.join("\n\n") : t(`<@${user.id}> n'a pas encore de vouch.`, `<@${user.id}> has no vouch yet.`))
      .addFields({ name: "Total", value: `**${st.count}**`, inline: true }, { name: t("Moyenne", "Average"), value: st.count ? `**${st.avg.toFixed(1)}/5**` : "—", inline: true }, { name: t("Classement", "Rank"), value: rank ? `**#${rank}**` : "—", inline: true });
    return i.reply({ embeds: [e], allowedMentions: { parse: [] } });
  };
  /* ---------- the vouch ranking panel: never reset, kept up to date in the background ---------- */
  /* Everyone ranked by all the vouches they ever got (then by average). */
  function vouchRanking() {
    return Object.entries(db.vouches)
      .map(([id, list]) => ({ id, count: list.length, avg: list.length ? list.reduce((a, v) => a + v.stars, 0) / list.length : 0 }))
      .filter((r) => r.count)
      .sort((a, b) => b.count - a.count || b.avg - a.avg);
  }
  async function vouchPanelBody(guild) {
    const rows = vouchRanking().slice(0, 10);
    const medal = ["🥇", "🥈", "🥉"];
    const members = await Promise.all(rows.map((r) => Promise.resolve(guild?.members?.fetch?.(r.id)).catch(() => null)));
    let file;
    if (rows.length) {
      const cards = await Promise.all(rows.map(async (r, k) => ({ name: members[k]?.displayName || members[k]?.user?.username || t("Ancien membre", "Former member"), level: r.count, into: Math.round(r.avg * 100), need: 500, xp: 0, sub: `${r.avg.toFixed(1)}/5`, avatar: members[k] ? await loadAvatar(members[k], 64).catch(() => null) : null })));
      file = new AttachmentBuilder(gfx.leaderboard(cards, { title: "TOP VOUCHES", level: "VOUCHES" }), { name: "vouches.png" });
    } else file = new AttachmentBuilder(gfx.banner("AZARI", "TOP VOUCHES", "#5a3a05", "#f1c40f"), { name: "vouches.png" });
    const list = rows.length ? rows.map((r, k) => `${medal[k] || `**${k + 1}.**`} <@${r.id}> · **${r.count}** vouch(es) · ${r.avg.toFixed(1)}/5`).join("\n") : t("*Personne pour le moment : sois le premier à recevoir un vouch !*", "*Nobody yet: be the first to get a vouch!*");
    const e = embed(0xf1c40f)
      .setTitle(t("🏆  Top vouches", "🏆  Top vouches"))
      .setDescription(`${list}\n\n⭐ ${t("Pour vouch quelqu'un, utilise", "To vouch for someone, use")} \`/vouch\``)
      .setImage("attachment://vouches.png");
    return { embeds: [e], files: [file], components: [], allowedMentions: { parse: [] } };
  }
  /* What the panel shows: when it changes, the panel is redrawn. */
  const panelSignature = (guild) => JSON.stringify(vouchRanking().slice(0, 10).map((r) => [r.id, r.count, r.avg.toFixed(1), guild?.members?.cache?.get?.(r.id)?.displayName || ""]));
  let panelShown = "";
  let panelBusy = false;
  async function refreshVouchPanel(force = false) {
    const cfg = db.cfg.vouch;
    if (!cfg.panelChannelId || !cfg.panelMsgId || panelBusy) return false;
    panelBusy = true;
    try {
      const channel = await Promise.resolve(client?.channels?.fetch?.(cfg.panelChannelId)).catch(() => null);
      const sig = panelSignature(channel?.guild);
      if (!force && sig === panelShown) return false; // nothing changed: nothing to do
      const message = channel ? await Promise.resolve(channel.messages?.fetch?.(cfg.panelMsgId)).catch(() => null) : null;
      if (!message) {
        cfg.panelMsgId = ""; // the panel was deleted: stop updating it
        save();
        return false;
      }
      await message.edit({ ...(await vouchPanelBody(channel.guild)), attachments: [] });
      panelShown = sig;
      return true;
    } finally {
      panelBusy = false;
    }
  }
  const queueVouchPanel = () => {
    panelShown = ""; // the next check (within a second) redraws it
  };

  /* ---------- the vouch channel: a reminder always at the bottom, and plain messages are turned into a hint ---------- */
  const STICKY_WAIT = 1500;
  const stickyTimers = new Map();
  /* A discreet reminder: one small grey line, no ping, no notification. */
  const stickyBody = () => ({
    content: t(`-# ⭐ Pour laisser un vouch, utilise **\`/vouch\`** · ${MM_ON ? "middleman" : "membre"} · note · objet · commentaire`, "-# ⭐ To leave a vouch, use **`/vouch`** · member · rating · item · comment"),
    flags: MessageFlags.SuppressNotifications,
    allowedMentions: { parse: [] },
  });
  /* The reminder is moved to the bottom (old one deleted, new one posted). */
  let stickyChain = Promise.resolve();
  function postSticky(channel) {
    stickyChain = stickyChain.then(() => moveSticky(channel)).catch(() => {});
    return stickyChain;
  }
  async function moveSticky(channel) {
    const cfg = db.cfg.vouch;
    if (!channel?.send) return;
    if (cfg.stickyMsgId) {
      const old = await Promise.resolve(channel.messages?.fetch?.(cfg.stickyMsgId)).catch(() => null);
      await old?.delete?.().catch(() => {});
    }
    const message = await channel.send(stickyBody()).catch(() => null);
    cfg.stickyMsgId = message?.id || "";
    save();
  }
  function queueSticky(channel) {
    if (!channel?.id || stickyTimers.has(channel.id)) return;
    const timer = setTimeout(() => {
      stickyTimers.delete(channel.id);
      postSticky(channel).catch(() => {});
    }, STICKY_WAIT);
    timer.unref?.();
    stickyTimers.set(channel.id, timer);
  }
  /* A normal message in the vouch channel: removed, with a short hint that disappears. Staff can still talk. */
  async function onVouchChannelMessage(message) {
    const id = vouchChannelId();
    if (!id || message.channelId !== id || message.author?.bot || !message.guild) return false;
    if (message.member?.permissions?.has?.(P.ManageMessages)) {
      queueSticky(message.channel);
      return false;
    }
    await message.delete?.().catch(() => {});
    const hint = await Promise.resolve(message.channel.send?.({ content: t(`<@${message.author.id}> ici on vouch uniquement avec **\`/vouch\`** ⭐`, `<@${message.author.id}> here you can only vouch with **\`/vouch\`** ⭐`), allowedMentions: { users: [message.author.id] } })).catch(() => null);
    if (hint?.delete) setTimeout(() => hint.delete().catch(() => {}), 8000).unref?.();
    return true;
  }

  /* The roles that can be vouched: the ones set with /vouchadmin role, the middleman role of the applications, and every cross-trade role. */
  /* Every role with "MM" in its name is a middleman role automatically (ECHO MM, GHOST MM...), unless removed with /vouchadmin role. */
  const MM_NAME = /(^|[^a-z0-9])mm([^a-z0-9]|$)|middle\s*man/i;
  const autoMmRoles = (guild) => [...(guild?.roles?.cache?.values?.() || [])].filter((r) => r && !r.managed && r.id !== guild.roles.everyone?.id && MM_NAME.test(String(r.name || ""))).map((r) => r.id);
  const vouchRoles = (guild) => (!MM_ON ? db.cfg.vouch.roles.filter((id) => id && !db.cfg.vouch.excluded.includes(id) && guild?.roles?.cache?.get?.(id)) : [...new Set([...db.cfg.vouch.roles, db.cfg.apps.mmRoleId, ...db.cfg.cross.cats.flatMap((x) => x.roles || []), ...autoMmRoles(guild)].filter((id) => id && !db.cfg.vouch.excluded.includes(id)))]);

  H.vouchadmin = async (i) => {
    const sub = i.options.getSubcommand();
    if (need_perm(i, P.ManageGuild)) return;
    if (sub === "role") {
      const role = i.options.getRole("role");
      if (role.id === i.guild.roles.everyone?.id) return reply(i, no(t("Pas @everyone : seuls les middlemen peuvent être vouchés.", "Not @everyone: only middlemen can be vouched.")));
      // in the list = taken out (an automatic one goes to the excluded list); not in it = put in
      const on = vouchRoles(i.guild).includes(role.id);
      if (on) {
        db.cfg.vouch.roles = db.cfg.vouch.roles.filter((id) => id !== role.id);
        if (vouchRoles(i.guild).includes(role.id)) db.cfg.vouch.excluded.push(role.id);
      } else {
        db.cfg.vouch.excluded = db.cfg.vouch.excluded.filter((id) => id !== role.id);
        if (!vouchRoles(i.guild).includes(role.id)) db.cfg.vouch.roles.push(role.id);
      }
      save();
      return reply(i, ok(on ? t(`<@&${role.id}> ne peut plus recevoir de vouches.`, `<@&${role.id}> can no longer receive vouches.`) : t(`<@&${role.id}> peut maintenant recevoir des vouches.`, `<@&${role.id}> can now receive vouches.`)));
    }
    if (sub === "roles") {
      const list = vouchRoles(i.guild);
      if (!MM_ON) return reply(i, ok(list.length ? t(`⭐ Seuls ces rôles peuvent recevoir des vouches : ${list.map((id) => `<@&${id}>`).join(" ")}\n-# \`/vouchadmin role\` en ajoute ou en retire. Sans rôle, tout le monde peut en recevoir.`, `⭐ Can receive vouches: ${list.map((id) => `<@&${id}>`).join(" ")}`) : t("⭐ **Tout le monde** peut recevoir des vouches. Pour les réserver à certains rôles (vendeurs, staff…), fais `/vouchadmin role`.", "⭐ Everyone can receive vouches.")));
      return reply(i, list.length ? t(`⭐ Peuvent recevoir des vouches : ${list.map((id) => `<@&${id}>`).join(" ")}\n-# Ajoutés automatiquement : les rôles avec « MM » dans leur nom, le rôle de \`/apps mmrole\` et ceux de \`/crosstrade\`. \`/vouchadmin role\` en retire ou en ajoute.`, `⭐ Can receive vouches: ${list.map((id) => `<@&${id}>`).join(" ")}`) : no(t("Aucun rôle : fais `/vouchadmin role`.", "No role: use `/vouchadmin role`.")));
    }
    if (sub === "panel") {
      const cfg = db.cfg.vouch;
      const channel = i.options.getChannel?.("salon") || i.channel;
      if (!channel?.send) return reply(i, no(t("Je ne peux pas écrire dans ce salon.", "I cannot write in that channel.")));
      await i.deferReply({ flags: ephemeral });
      // only one panel: the old one is removed
      if (cfg.panelChannelId && cfg.panelMsgId) {
        const old = await Promise.resolve(i.guild.channels.fetch(cfg.panelChannelId)).catch(() => null);
        const message = await Promise.resolve(old?.messages?.fetch?.(cfg.panelMsgId)).catch(() => null);
        await message?.delete?.().catch(() => {});
      }
      let message;
      try {
        message = await channel.send(await vouchPanelBody(i.guild));
      } catch (error) {
        console.error("⚠️ Vouch panel:", error?.message || error);
        return i.editReply(no(t(`Je ne peux pas écrire dans <#${channel.id}>.`, `I cannot write in <#${channel.id}>.`)));
      }
      cfg.panelChannelId = channel.id;
      cfg.panelMsgId = message?.id || "";
      panelShown = panelSignature(i.guild);
      save(true);
      return i.editReply(ok(t(`Top vouches posté dans <#${channel.id}> : il se met à jour tout seul et ne se remet jamais à zéro.`, `Top vouches posted in <#${channel.id}>: it updates by itself and never resets.`)));
    }
    if (sub === "salon") {
      const channel = i.options.getChannel?.("salon");
      db.cfg.vouch.channelId = channel?.id || i.channelId;
      db.cfg.vouch.stickyMsgId = "";
      save();
      await postSticky(channel || i.channel).catch(() => {});
      return reply(i, ok(t(`Les vouches seront postés dans <#${db.cfg.vouch.channelId}>.`, `Vouches will be posted in <#${db.cfg.vouch.channelId}>.`)));
    }
    if (sub === "retirer") {
      const n = i.options.getInteger("numero");
      for (const [id, list] of Object.entries(db.vouches)) {
        const k = list.findIndex((v) => v.n === n);
        if (k < 0) continue;
        const [v] = list.splice(k, 1);
        if (!list.length) delete db.vouches[id];
        save(true);
        queueVouchPanel();
        const channel = await Promise.resolve(i.guild.channels.fetch(v.channelId)).catch(() => null);
        const message = await channel?.messages?.fetch?.(v.msgId).catch(() => null);
        await message?.delete?.().catch(() => {});
        await log(i.guild, `🗑️ **Vouch #${n}** ${t("retiré par", "removed by")} <@${i.user.id}>  ·  <@${v.from}> ➜ <@${id}>`, 0xed4245);
        return reply(i, ok(t(`Vouch #${n} retiré (de <@${v.from}> pour <@${id}>).`, `Vouch #${n} removed (from <@${v.from}> for <@${id}>).`)));
      }
      return reply(i, no(t(`Aucun vouch #${n}.`, `No vouch #${n}.`)));
    }
    if (sub === "reset") {
      const user = i.options.getUser("membre");
      const count = (db.vouches[user.id] || []).length;
      delete db.vouches[user.id];
      save(true);
      queueVouchPanel();
      return reply(i, count ? ok(t(`${count} vouch(es) de <@${user.id}> effacé(s).`, `${count} vouch(es) of <@${user.id}> cleared.`)) : no(t(`<@${user.id}> n'a aucun vouch.`, `<@${user.id}> has no vouch.`)));
    }
  };

  /* small fun */
  const BALL = {
    fr: ["Oui, sans aucun doute.", "C'est certain.", "Très probable.", "Les signes disent oui.", "Demande plus tard.", "Je ne peux pas te répondre maintenant.", "Peu probable.", "Mes sources disent non.", "Non.", "Certainement pas."],
    en: ["Yes, without a doubt.", "It is certain.", "Very likely.", "Signs point to yes.", "Ask again later.", "Cannot predict now.", "Unlikely.", "My sources say no.", "No.", "Definitely not."],
  };
  H["8ball"] = (i) => {
    const question = i.options.getString("question");
    if (!question) return startQuiz(i, "random");
    const card = picture("8ball.png", gfx.eightBall());
    return i.reply({
      embeds: [embed(0x2c2f33).setTitle(t("🎱 Boule magique", "🎱 Magic 8-ball")).setThumbnail(card.url).addFields({ name: t("Question", "Question"), value: question }, { name: t("Réponse", "Answer"), value: BALL[FR ? "fr" : "en"][Math.floor(Math.random() * 10)] })],
      files: [card.file],
    });
  };
  H.coinflip = (i) => {
    const heads = Math.random() < 0.5;
    const card = picture("coin.png", gfx.coin(heads ? "A" : "B", heads ? t("F", "H") : t("P", "T"), heads ? t("FACE", "HEADS") : t("PILE", "TAILS")));
    return i.reply({ embeds: [embed(0xf1c40f).setTitle(`🪙 ${heads ? t("Face", "Heads") : t("Pile", "Tails")} !`).setImage(card.url)], files: [card.file] });
  };
  H.dice = (i) => {
    const faces = i.options.getInteger("faces") || 6;
    const value = 1 + Math.floor(Math.random() * faces);
    const card = picture("dice.png", gfx.dice(faces, value));
    return i.reply({ embeds: [embed(0xe74c3c).setTitle(`🎲 d${faces} → ${value}`).setImage(card.url)], files: [card.file] });
  };

  /* ---------- quiz: a picture and a question, the first right answer in the channel wins xp ---------- */
  const norm = (text) => String(text ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
  // [flag code, French name, English name, other accepted answers]
  const FLAGS = [
    ["fr", "France", "France"], ["de", "Allemagne", "Germany"], ["it", "Italie", "Italy"], ["es", "Espagne", "Spain"], ["pt", "Portugal", "Portugal"], ["be", "Belgique", "Belgium"],
    ["ch", "Suisse", "Switzerland"], ["nl", "Pays-Bas", "Netherlands", ["hollande", "holland"]], ["gb", "Royaume-Uni", "United Kingdom", ["angleterre", "england", "uk"]], ["us", "États-Unis", "United States", ["usa", "etats unis", "amerique", "america"]],
    ["ca", "Canada", "Canada"], ["mx", "Mexique", "Mexico"], ["br", "Brésil", "Brazil"], ["ar", "Argentine", "Argentina"], ["jp", "Japon", "Japan"], ["cn", "Chine", "China"],
    ["kr", "Corée du Sud", "South Korea", ["coree", "korea"]], ["in", "Inde", "India"], ["ru", "Russie", "Russia"], ["tr", "Turquie", "Turkey"], ["eg", "Égypte", "Egypt"], ["ma", "Maroc", "Morocco"],
    ["dz", "Algérie", "Algeria"], ["tn", "Tunisie", "Tunisia"], ["sn", "Sénégal", "Senegal"], ["ci", "Côte d'Ivoire", "Ivory Coast", ["cote d ivoire"]], ["ng", "Nigéria", "Nigeria"], ["za", "Afrique du Sud", "South Africa"],
    ["au", "Australie", "Australia"], ["nz", "Nouvelle-Zélande", "New Zealand"], ["se", "Suède", "Sweden"], ["no", "Norvège", "Norway"], ["dk", "Danemark", "Denmark"], ["fi", "Finlande", "Finland"],
    ["pl", "Pologne", "Poland"], ["gr", "Grèce", "Greece"], ["ie", "Irlande", "Ireland"], ["at", "Autriche", "Austria"], ["ua", "Ukraine", "Ukraine"], ["sa", "Arabie saoudite", "Saudi Arabia"],
    ["cm", "Cameroun", "Cameroon"], ["ro", "Roumanie", "Romania"],
  ];
  const WORDS = {
    fr: ["ORDINATEUR", "TELEPHONE", "BIBLIOTHEQUE", "CHOCOLAT", "VOITURE", "MONTAGNE", "GUITARE", "FENETRE", "ELEPHANT", "PYRAMIDE", "PAPILLON", "BOULANGERIE", "AVENTURE", "TROTTINETTE", "DINOSAURE", "PARAPLUIE", "CROISSANT", "ASTRONAUTE", "TELEVISION", "CHAMPIGNON"],
    en: ["COMPUTER", "TELEPHONE", "LIBRARY", "CHOCOLATE", "MOUNTAIN", "GUITAR", "WINDOW", "ELEPHANT", "PYRAMID", "BUTTERFLY", "BAKERY", "ADVENTURE", "SCOOTER", "DINOSAUR", "UMBRELLA", "SANDWICH", "ASTRONAUT", "TELEVISION", "MUSHROOM", "KEYBOARD"],
  };
  const pick = (list) => list[Math.floor(Math.random() * list.length)];
  const shuffle = (word) => {
    const letters = word.split("");
    for (let n = 0; n < 20; n++) {
      for (let k = letters.length - 1; k > 0; k--) {
        const j = Math.floor(Math.random() * (k + 1));
        [letters[k], letters[j]] = [letters[j], letters[k]];
      }
      if (letters.join("") !== word) break;
    }
    return letters.join("");
  };
  const QUIZ_SECONDS = 30;
  const quizzes = new Map(); // channelId -> running quiz
  let canRead = true;

  function makeQuiz(type) {
    const kind = type === "random" || !type ? pick(["flag", "math", "word"]) : type;
    if (kind === "flag") {
      const [code, frName, enName, extra = []] = pick(FLAGS);
      const answers = [...new Set([norm(frName), norm(enName), ...extra.map(norm)])];
      return { kind, question: t("🏳️ De quel pays est ce drapeau ?", "🏳️ Which country is this flag?"), imageUrl: `https://flagcdn.com/w640/${code}.png`, answers, reveal: FR ? frName : enName };
    }
    if (kind === "word") {
      const word = pick(WORDS[FR ? "fr" : "en"]);
      return { kind, question: t("🔤 Remets les lettres dans l'ordre : quel est ce mot ?", "🔤 Put the letters in order: what is this word?"), image: gfx.quizCard([shuffle(word)], "QUIZ", { spacing: 10 }), answers: [norm(word)], reveal: word.toLowerCase() };
    }
    const op = pick(["+", "-", "*"]);
    let a = 0;
    let b = 0;
    if (op === "*") { a = 2 + Math.floor(Math.random() * 11); b = 2 + Math.floor(Math.random() * 11); }
    else { a = 10 + Math.floor(Math.random() * 90); b = 10 + Math.floor(Math.random() * 90); if (op === "-" && b > a) [a, b] = [b, a]; }
    const result = op === "+" ? a + b : op === "-" ? a - b : a * b;
    return { kind: "math", question: t("🧮 Combien font ce calcul ?", "🧮 What is the result?"), image: gfx.quizCard([`${a} ${op === "*" ? "×" : op} ${b} = ?`], "QUIZ"), answers: [String(result)], reveal: String(result) };
  }

  /* Builds the quiz message and registers the quiz of the channel (call armQuiz once it is posted). */
  function buildQuiz(type, channel) {
    const q = makeQuiz(type);
    const xp = db.cfg.levels.quizXp;
    const e = embed(0x9b59b6).setTitle(q.question).setDescription(t(`Écris la réponse dans le salon ! **${QUIZ_SECONDS} secondes**, la première bonne réponse gagne **${xp} XP**.`, `Type the answer in the channel! **${QUIZ_SECONDS} seconds**, the first right answer wins **${xp} XP**.`));
    const body = { embeds: [e] };
    if (q.image) {
      const card = picture("quiz.png", q.image);
      e.setImage(card.url);
      body.files = [card.file];
    } else e.setImage(q.imageUrl);
    quizzes.set(channel.id, { ...q, xp, channel });
    return body;
  }
  function armQuiz(channelId) {
    const running = quizzes.get(channelId);
    if (!running) return;
    clearTimeout(running.timer);
    running.at = Date.now();
    running.timer = setTimeout(() => expireQuiz(channelId), QUIZ_SECONDS * 1000);
    running.timer.unref?.();
  }
  /* a quiz that was never shown (Discord too slow) or that should be over does not block the channel */
  function quizBusy(channelId) {
    const q = quizzes.get(channelId);
    if (!q) return false;
    if (q.timer && q.at && Date.now() - q.at < (QUIZ_SECONDS + 15) * 1000) return true;
    clearTimeout(q.timer);
    quizzes.delete(channelId);
    return false;
  }

  async function startQuiz(i, type) {
    if (!canRead) return reply(i, no(t("Le quiz a besoin de lire les messages : active « Message Content Intent » dans le Developer Portal (onglet Bot), puis redémarre le bot.", "The quiz needs to read messages: switch on \"Message Content Intent\" in the Developer Portal (Bot tab), then restart the bot.")));
    if (quizBusy(i.channelId)) return reply(i, no(t("Un quiz est déjà en cours dans ce salon.", "A quiz is already running in this channel.")));
    await i.deferReply(); // the picture takes a moment: Discord is told to wait
    const body = buildQuiz(type, i.channel);
    armQuiz(i.channelId);
    try {
      await i.editReply(body);
    } catch (error) {
      // not shown: the quiz is forgotten, so it does not block the channel
      clearTimeout(quizzes.get(i.channelId)?.timer);
      quizzes.delete(i.channelId);
      throw error;
    }
  }

  /* ---------- automatic quiz: one every N minutes (30 by default) in the chosen channel ---------- */
  async function tickAutoQuiz() {
    const cfg = db.cfg.autoquiz;
    if (!cfg.on || !cfg.channelId || !canRead) return;
    const now = Date.now();
    if (!cfg.nextAt) {
      cfg.nextAt = now + cfg.minutes * 60_000;
      save();
      return;
    }
    if (now < cfg.nextAt) return;
    cfg.nextAt = now + cfg.minutes * 60_000;
    save();
    const channel = await Promise.resolve(client?.channels?.fetch?.(cfg.channelId)).catch(() => null);
    if (!channel?.isTextBased?.() || quizBusy(channel.id)) return;
    const body = buildQuiz("random", channel);
    armQuiz(channel.id);
    try {
      await channel.send(body);
    } catch (error) {
      clearTimeout(quizzes.get(channel.id)?.timer);
      quizzes.delete(channel.id);
      console.error("⚠️ Auto quiz could not be posted:", error?.message || error);
      return;
    }
    armQuiz(channel.id);
  }
  H.autoquiz = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    const cfg = db.cfg.autoquiz;
    const sub = i.options.getSubcommand();
    if (sub === "start") {
      if (!canRead) return reply(i, no(t("Le quiz a besoin de lire les messages : active « Message Content Intent » dans le Developer Portal (onglet Bot), puis redémarre le bot.", "The quiz needs to read messages: switch on \"Message Content Intent\" in the Developer Portal (Bot tab), then restart the bot.")));
      const channel = i.options.getChannel("salon");
      cfg.channelId = channel?.id || i.channelId;
      cfg.minutes = i.options.getInteger("minutes") || 30;
      cfg.on = true;
      cfg.nextAt = Date.now(); // the first one comes within the minute
      save();
      return reply(i, ok(t(`Un quiz sera lancé toutes les **${cfg.minutes} minutes** dans <#${cfg.channelId}>. Le premier arrive dans moins d'une minute.`, `A quiz will start every **${cfg.minutes} minutes** in <#${cfg.channelId}>. The first one comes within a minute.`)));
    }
    if (sub === "stop") {
      cfg.on = false;
      cfg.nextAt = 0;
      save();
      return reply(i, ok(t("Quiz automatique arrêté.", "Automatic quiz stopped.")));
    }
    return reply(i, cfg.on ? t(`✅ Un quiz toutes les ${cfg.minutes} min dans <#${cfg.channelId}>. Prochain <t:${Math.floor((cfg.nextAt || Date.now()) / 1000)}:R>.`, `✅ A quiz every ${cfg.minutes} min in <#${cfg.channelId}>. Next one <t:${Math.floor((cfg.nextAt || Date.now()) / 1000)}:R>.`) : t("❌ Le quiz automatique est arrêté. Lance-le avec `/autoquiz start`.", "❌ The automatic quiz is off. Start it with `/autoquiz start`."));
  };
  H.quiz = (i) => startQuiz(i, i.options.getString("type") || "random");

  async function expireQuiz(channelId) {
    const q = quizzes.get(channelId);
    if (!q) return;
    quizzes.delete(channelId);
    await q.channel.send({ embeds: [embed(0x747f8d).setDescription(t(`⏰ Temps écoulé ! La réponse était **${q.reveal}**.`, `⏰ Time is up! The answer was **${q.reveal}**.`))] }).catch(() => {});
  }

  /* Returns true when the message was the right answer of the quiz of its channel. */
  async function onQuizAnswer(message) {
    const q = quizzes.get(message.channelId);
    if (!q || message.author.bot || !message.member) return false;
    const text = norm(message.content);
    if (!text || !q.answers.some((a) => text === a || ` ${text} `.includes(` ${a} `))) return false;
    clearTimeout(q.timer);
    quizzes.delete(message.channelId);
    await message.channel.send({ content: `<@${message.author.id}>`, embeds: [embed(0x57f287).setDescription(t(`🎉 Bravo ! La réponse était **${q.reveal}**.\n**+${q.xp} XP** pour toi !`, `🎉 Well done! The answer was **${q.reveal}**.\n**+${q.xp} XP** for you!`))], allowedMentions: { users: [message.author.id] } }).catch(() => {});
    await addXp(message.member, q.xp, message.channel);
    return true;
  }

  H.avatar = (i) => {
    const user = i.options.getUser("membre") || i.user;
    return i.reply({ embeds: [embed().setTitle(user.username).setImage(user.displayAvatarURL({ size: 1024 }))] });
  };
  H.userinfo = async (i) => {
    const user = i.options.getUser("membre") || i.user;
    const member = await i.guild.members.fetch(user.id).catch(() => null);
    const e = embed()
      .setTitle(user.username)
      .setThumbnail(user.displayAvatarURL?.())
      .addFields(
        { name: "ID", value: user.id, inline: true },
        { name: t("Compte créé", "Account created"), value: `<t:${Math.floor(user.createdTimestamp / 1000)}:R>`, inline: true },
        { name: t("A rejoint", "Joined"), value: member?.joinedTimestamp ? `<t:${Math.floor(member.joinedTimestamp / 1000)}:R>` : "—", inline: true },
        { name: t("Niveau", "Level"), value: `${levelOf(db.xp[user.id] || 0).level}`, inline: true },
        { name: t("Avertissements", "Warnings"), value: `${(db.warns[user.id] || []).length}`, inline: true }
      );
    return i.reply({ embeds: [e] });
  };
  H.serverinfo = async (i) => {
    const g = i.guild;
    return i.reply({
      embeds: [
        embed()
          .setTitle(g.name)
          .setThumbnail(g.iconURL?.() || null)
          .addFields(
            { name: t("Membres", "Members"), value: String(g.memberCount), inline: true },
            { name: t("Salons", "Channels"), value: String(g.channels.cache.size), inline: true },
            { name: t("Rôles", "Roles"), value: String(g.roles.cache.size), inline: true },
            { name: t("Créé", "Created"), value: `<t:${Math.floor(g.createdTimestamp / 1000)}:R>`, inline: true },
            { name: t("Propriétaire", "Owner"), value: `<@${g.ownerId}>`, inline: true }
          ),
      ],
    });
  };
  H.ping = (i) => i.reply(`🏓 ${Math.round(client?.ws?.ping ?? 0)} ms`);
  /* ---------- /setup: channels made (and removed) by the bot ---------- */
  // kind: text | readonly | private | privatetext. Every name is created once, remembered, and only those are ever deleted.
  const TEMPLATES = {
    azari: [
      { category: t("📌 INFORMATIONS", "📌 INFORMATION"), channels: [
        { key: "rules", name: t("📜│règlement", "📜│rules"), kind: "readonly" },
        { key: "news", name: t("📢│annonces", "📢│announcements"), kind: "readonly" },
        { key: "welcome", name: t("👋│bienvenue", "👋│welcome"), kind: "readonly" },
        { key: "goodbye", name: t("🚪│au-revoir", "🚪│goodbye"), kind: "readonly" },
        { key: "pings", name: t("🔔│rôles", "🔔│roles"), kind: "readonly", topic: t("Choisis pour quoi tu veux être mentionné.", "Pick what you want to be pinged for.") },
        { key: "boosts", name: t("🚀│boosts", "🚀│boosts"), kind: "readonly", topic: t("Merci à tous ceux qui boostent Azari !", "Thanks to everyone boosting Azari!") },
        { key: "partners", name: t("🤝│partenariats", "🤝│partners"), kind: "readonly" },
      ] },
      { category: t("💬 COMMUNAUTÉ", "💬 COMMUNITY"), channels: [
        { key: "general", name: t("💬│général", "💬│general"), kind: "text" },
        { key: "media", name: t("🖼️│médias", "🖼️│media"), kind: "text", slow: 10 },
        { key: "memes", name: t("😂│memes", "😂│memes"), kind: "text", slow: 10 },
        { key: "commands", name: t("🤖│commandes", "🤖│commands"), kind: "text", topic: t("Les commandes du bot, ici : /rank, /coins, /help…", "Bot commands here: /rank, /coins, /help…") },
        { key: "suggestions", name: t("💡│suggestions", "💡│suggestions"), kind: "readonly", topic: t("Propose une idée avec /suggest.", "Suggest an idea with /suggest.") },
        { key: "counting", name: t("🔢│comptage", "🔢│counting"), kind: "text", topic: t("On compte 1, 2, 3… sans se tromper, et pas deux fois de suite.", "Count 1, 2, 3… without mistakes, never twice in a row.") },
        { key: "levels", name: t("📈│niveaux", "📈│levels"), kind: "readonly" },
        { key: "xp", name: t("⭐│xp", "⭐│xp"), kind: "readonly", topic: t("Un message à chaque palier d'XP.", "A message at every XP step.") },
      ] },
      { category: t("🎉 ÉVÉNEMENTS", "🎉 EVENTS"), channels: [
        { key: "giveaways", name: t("🎁│giveaways", "🎁│giveaways"), kind: "readonly" },
        { key: "events", name: t("🎮│events", "🎮│events"), kind: "readonly" },
        { key: "polls", name: t("📊│sondages", "📊│polls"), kind: "readonly" },
        { key: "quiz", name: t("❓│quiz", "❓│quiz"), kind: "text", topic: t("Un quiz toutes les 30 minutes : le premier qui répond gagne de l'XP.", "A quiz every 30 minutes: the first right answer wins XP.") },
      ] },
      { category: t("🎫 SUPPORT", "🎫 SUPPORT"), channels: [
        { key: "tickets", name: t("🎫│tickets", "🎫│tickets"), kind: "readonly", topic: t("Accès VIP et récompenses : ouvre un ticket ici.", "VIP access and rewards: open a ticket here.") },
        { key: "help", name: t("🆘│aide", "🆘│help"), kind: "text" },
      ] },
      { category: t("🔒 STAFF", "🔒 STAFF"), private: true, channels: [
        { key: "staff", name: t("🛡️│staff", "🛡️│staff"), kind: "privatetext" },
        { key: "logs", name: t("📋│logs", "📋│logs"), kind: "privatetext" },
        { key: "scamalerts", name: t("🚨│alertes", "🚨│alerts"), kind: "privatetext" },
      ] },
    ],
    full: [
      { category: t("📌 INFORMATIONS", "📌 INFORMATION"), channels: [
        { key: "rules", name: t("📜│règles", "📜│rules"), kind: "readonly" },
        { key: "news", name: t("📢│annonces", "📢│announcements"), kind: "readonly" },
        { key: "welcome", name: t("👋│bienvenue", "👋│welcome"), kind: "readonly" },
        { key: "goodbye", name: t("🚪│au-revoir", "🚪│goodbye"), kind: "readonly" },
      ] },
      { category: t("💬 COMMUNAUTÉ", "💬 COMMUNITY"), channels: [
        { key: "general", name: t("💬│général", "💬│general"), kind: "text" },
        { key: "media", name: t("🖼️│médias", "🖼️│media"), kind: "text" },
        { key: "commands", name: t("🤖│commandes", "🤖│commands"), kind: "text" },
        { key: "suggestions", name: t("💡│suggestions", "💡│suggestions"), kind: "readonly" },
        { key: "levels", name: t("📈│niveaux", "📈│levels"), kind: "text" },
        { key: "xp", name: t("⭐│xp", "⭐│xp"), kind: "readonly", topic: t("Un message à chaque palier d'XP.", "A message at every XP step.") },
      ] },
      { category: t("🎉 ÉVÉNEMENTS", "🎉 EVENTS"), channels: [
        { key: "giveaways", name: t("🎁│concours", "🎁│giveaways"), kind: "readonly" },
        { key: "polls", name: t("📊│sondages", "📊│polls"), kind: "readonly" },
      ] },
      { category: t("🔒 STAFF", "🔒 STAFF"), private: true, channels: [
        { key: "logs", name: t("📋│logs", "📋│logs"), kind: "privatetext" },
        { key: "staff", name: t("🛡️│staff", "🛡️│staff"), kind: "privatetext" },
      ] },
    ],
    minimal: [
      { category: t("💬 SERVEUR", "💬 SERVER"), channels: [
        { key: "welcome", name: t("👋│bienvenue", "👋│welcome"), kind: "readonly" },
        { key: "goodbye", name: t("🚪│au-revoir", "🚪│goodbye"), kind: "readonly" },
        { key: "general", name: t("💬│général", "💬│general"), kind: "text" },
      ] },
      { category: t("🔒 STAFF", "🔒 STAFF"), private: true, channels: [{ key: "logs", name: t("📋│logs", "📋│logs"), kind: "privatetext" }] },
    ],
  };

  function overwritesFor(guild, kind, isPrivate) {
    const everyone = guild.roles.everyone.id;
    const me = client?.user?.id;
    const bot = me ? [{ id: me, allow: [P.ViewChannel, P.SendMessages, P.EmbedLinks, P.ManageChannels, P.ReadMessageHistory] }] : [];
    if (isPrivate || kind === "private" || kind === "privatetext") return [{ id: everyone, deny: [P.ViewChannel] }, ...bot];
    if (kind === "readonly") return [{ id: everyone, deny: [P.SendMessages, P.AddReactions] }, ...bot];
    return [];
  }

  /* ---------- /setup voc-create: lots of different voice channels ---------- */
  const nums = (key, emoji, fr, en, count, limit = 0) => Array.from({ length: count }, (_, n) => ({ key: `${key}${n + 1}`, name: `${emoji}│${t(fr, en)} ${n + 1}`, limit }));
  const one = (key, emoji, fr, en, limit = 0) => ({ key, name: `${emoji}│${t(fr, en)}`, limit });
  const hubChannel = () => ({ key: "hub", name: t("➕│Créer ton vocal", "➕│Create your voice"), limit: 0 });
  const VOICE_TEMPLATES = {
    big: [
      { category: t("🔊 ACCUEIL", "🔊 LOBBY"), channels: [hubChannel(), ...nums("gen", "🎙️", "Général", "General", 3), one("lounge", "🛋️", "Lounge", "Lounge")] },
      { category: t("🔒 STAFF", "🔒 STAFF"), private: true, channels: [...nums("staff", "🛡️", "Staff", "Staff", 2), one("meeting", "📋", "Réunion", "Meeting"), one("interview", "🧑‍💼", "Entretien", "Interview")] },
      { category: t("🤝 TRADE", "🤝 TRADE"), channels: nums("trade", "🤝", "Trade", "Trade", 3) },
      { category: t("🎮 GAMING", "🎮 GAMING"), channels: [...nums("game", "🎮", "Gaming", "Gaming", 4), one("duo", "👥", "Duo", "Duo", 2), one("trio", "👥", "Trio", "Trio", 3), one("squad", "👥", "Squad", "Squad", 4), one("lfg", "🔎", "Recherche de team", "Looking for team")] },
      { category: t("🆘 SUPPORT", "🆘 SUPPORT"), channels: nums("support", "🆘", "Support", "Support", 2) },
      { category: t("🎵 DÉTENTE", "🎵 CHILL"), channels: [one("music1", "🎵", "Musique 1", "Music 1"), one("music2", "🎵", "Musique 2", "Music 2"), one("chill", "😌", "Chill", "Chill"), one("lofi", "📻", "Lo-fi", "Lo-fi"), one("movie", "🎬", "Film", "Movie"), one("stream", "📺", "Stream", "Stream"), one("karaoke", "🎤", "Karaoké", "Karaoke"), one("study", "📚", "Étude / Travail", "Study / Work")] },
      { category: t("🎉 ÉVÉNEMENTS", "🎉 EVENTS"), channels: [...nums("event", "🎉", "Événement", "Event", 2), one("party", "🥳", "Soirée", "Party")] },
      { category: t("😴 AFK", "😴 AFK"), channels: [one("afk", "😴", "AFK", "AFK")] },
    ],
    full: [
      { category: t("🔊 ACCUEIL", "🔊 LOBBY"), channels: [hubChannel(), ...nums("gen", "🎙️", "Général", "General", 3)] },
      { category: t("🔒 STAFF", "🔒 STAFF"), private: true, channels: [one("meeting", "📋", "Réunion", "Meeting"), one("staff", "🛡️", "Staff", "Staff")] },
      { category: t("🎮 GAMING", "🎮 GAMING"), channels: [...nums("game", "🎮", "Gaming", "Gaming", 4), one("duo", "👥", "Duo", "Duo", 2), one("trio", "👥", "Trio", "Trio", 3), one("squad", "👥", "Squad", "Squad", 4)] },
      { category: t("🎵 DÉTENTE", "🎵 CHILL"), channels: [one("music", "🎵", "Musique", "Music"), one("chill", "😌", "Chill", "Chill"), one("movie", "🎬", "Film", "Movie")] },
      { category: t("😴 AFK", "😴 AFK"), channels: [one("afk", "😴", "AFK", "AFK")] },
    ],
    minimal: [
      { category: t("🔊 VOCAUX", "🔊 VOICE"), channels: [hubChannel(), ...nums("gen", "🎙️", "Général", "General", 2)] },
      { category: t("🔒 STAFF", "🔒 STAFF"), private: true, channels: [one("meeting", "📋", "Réunion", "Meeting")] },
    ],
  };

  /* the voice channels of a template; returns how many were made and the "create your voice" hub */
  async function makeVoices(guild, key) {
    let channelsMade = 0;
    let hubId = "";
    for (const group of VOICE_TEMPLATES[key]) {
      const category = await guild.channels.create({ name: group.category, type: ChannelType.GuildCategory, permissionOverwrites: overwritesFor(guild, group.private ? "private" : "text", group.private), reason: "setup" });
      db.setup.voiceItems.push({ id: category.id, kind: "category" });
      for (const c of group.channels) {
        const channel = await guild.channels.create({ name: c.name, type: ChannelType.GuildVoice, parent: category.id, ...(c.limit ? { userLimit: c.limit } : {}), permissionOverwrites: overwritesFor(guild, group.private ? "private" : "voice", group.private), reason: "setup" });
        db.setup.voiceItems.push({ id: channel.id, kind: "voice", key: c.key });
        channelsMade++;
        if (c.key === "hub") {
          hubId = channel.id;
          db.voc.hubs.push(channel.id);
        }
      }
    }
    return { channelsMade, hubId };
  }
  async function setupVocCreate(i) {
    if (db.setup.voiceItems.length) return reply(i, no(t("Les vocaux ont déjà été créés. Utilise `/setup voc-delete` d'abord.", "The voice channels were already created. Use `/setup voc-delete` first.")));
    await i.deferReply({ flags: ephemeral });
    const key = VOICE_TEMPLATES[i.options.getString("modele")] ? i.options.getString("modele") : "big";
    const guild = i.guild;
    let channelsMade = 0;
    let hubId = "";
    try {
      for (const group of VOICE_TEMPLATES[key]) {
        const category = await guild.channels.create({ name: group.category, type: ChannelType.GuildCategory, permissionOverwrites: overwritesFor(guild, group.private ? "private" : "text", group.private), reason: "voice setup" });
        db.setup.voiceItems.push({ id: category.id, kind: "category" });
        for (const c of group.channels) {
          const channel = await guild.channels.create({ name: c.name, type: ChannelType.GuildVoice, parent: category.id, ...(c.limit ? { userLimit: c.limit } : {}), permissionOverwrites: overwritesFor(guild, "text", group.private), reason: "voice setup" });
          db.setup.voiceItems.push({ id: channel.id, kind: "voice", key: c.key });
          channelsMade++;
          if (c.key === "hub") {
            hubId = channel.id;
            db.voc.hubs.push(channel.id);
          }
        }
      }
    } catch (error) {
      save(true);
      console.error("⚠️ Voice setup error:", error?.message || error);
      return i.editReply(no(t(`Je n'ai créé que ${channelsMade} vocal(aux) : il me faut la permission « Gérer les salons ». Ce qui existe est gardé : \`/setup voc-delete\` le supprime.`, `I only created ${channelsMade} voice channel(s): I need the Manage Channels permission. What exists is kept: \`/setup voc-delete\` removes it.`)));
    }
    save(true);
    const cats = db.setup.voiceItems.filter((x) => x.kind === "category").length;
    return i.editReply(ok(t(`**${channelsMade} vocaux** créés dans ${cats} catégories.${hubId ? `\nEn rejoignant <#${hubId}>, chacun obtient son propre vocal (supprimé quand il est vide).` : ""}\nPour tout enlever : \`/setup voc-delete\`.`, `**${channelsMade} voice channels** created in ${cats} categories.${hubId ? `\nJoining <#${hubId}> gives everyone their own voice room (deleted when empty).` : ""}\nTo remove everything: \`/setup voc-delete\`.`)));
  }
  async function setupVocDeleteButton(i, answer) {
    if (!(i.memberPermissions?.has?.(P.Administrator) || i.member?.permissions?.has?.(P.Administrator))) return reply(i, no(t("Réservé aux administrateurs.", "Administrators only.")));
    if (answer !== "yes") return i.update({ content: t("Annulé.", "Cancelled."), components: [] });
    await i.update({ content: t("⏳ Suppression…", "⏳ Deleting…"), components: [] });
    let removed = 0;
    const ids = new Set(db.setup.voiceItems.map((x) => x.id));
    for (const item of [...db.setup.voiceItems].reverse()) {
      const channel = await i.guild.channels.fetch(item.id).catch(() => null);
      if (channel) {
        try {
          await channel.delete("voice setup delete");
          removed++;
        } catch {
          /* forgotten below */
        }
      }
    }
    db.voc.hubs = db.voc.hubs.filter((h) => !ids.has(h));
    for (const roomId of Object.keys(db.voc.rooms)) { // the personal rooms made from the hub go too
      const room = await i.guild.channels.fetch(roomId).catch(() => null);
      await room?.delete?.("voice setup delete").catch(() => {});
      delete db.voc.rooms[roomId];
    }
    db.setup.voiceItems = [];
    save(true);
    return i.editReply({ content: ok(t(`${removed} vocal(aux) et catégorie(s) supprimé(s).`, `${removed} voice channel(s) and category(ies) deleted.`)), components: [] });
  }

  async function setupCreate(i) {
    if (db.setup.items.length) return reply(i, no(t("Les salons ont déjà été créés. Utilise `/setup delete` d'abord, ou `/setup status`.", "The channels were already created. Use `/setup delete` first, or `/setup status`.")));
    await i.deferReply({ flags: ephemeral });
    const modelKey = TEMPLATES[i.options.getString("modele")] ? i.options.getString("modele") : "azari";
    const model = TEMPLATES[modelKey];
    const guild = i.guild;
    const made = {};
    try {
      for (const group of model) {
        const category = await guild.channels.create({ name: group.category, type: ChannelType.GuildCategory, permissionOverwrites: overwritesFor(guild, group.private ? "private" : "text", group.private), reason: "setup" });
        db.setup.items.push({ id: category.id, kind: "category" });
        for (const c of group.channels) {
          const channel = await guild.channels.create({ name: c.name, type: ChannelType.GuildText, parent: category.id, permissionOverwrites: overwritesFor(guild, c.kind, group.private), ...(c.slow ? { rateLimitPerUser: c.slow } : {}), ...(c.topic ? { topic: c.topic } : {}), ...(c.slow ? { rateLimitPerUser: c.slow } : {}), reason: "setup" });
          db.setup.items.push({ id: channel.id, kind: "text", key: c.key });
          made[c.key] = channel;
        }
      }
    } catch (error) {
      save(true);
      console.error("⚠️ Setup error:", error?.message || error);
      return i.editReply(no(t("Je n'ai pas pu tout créer (il me faut la permission « Gérer les salons »). Ce qui a déjà été créé est gardé : `/setup delete` le supprime.", "I could not create everything (I need the Manage Channels permission). What was created is kept: `/setup delete` removes it.")));
    }
    // wire the new channels to the tools
    if (made.welcome) {
      db.cfg.welcome.channelId = made.welcome.id;
      if (!db.cfg.welcome.message || db.setup.autoWelcome) {
        db.setup.autoWelcome = true; // a text written by the bot, replaced next time; a text typed with /welcome message is never touched
        db.cfg.welcome.message = t("Bienvenue {user} sur **{server}** ! Nous sommes {count}.", "Welcome {user} to **{server}**! We are {count}.");
      }
      if (!db.cfg.welcome.leave) db.cfg.welcome.leave = t("{user} a quitté {server}.", "{user} left {server}.");
    }
    if (made.goodbye) {
      db.cfg.welcome.leaveChannelId = made.goodbye.id;
      if (!db.cfg.welcome.leave) db.cfg.welcome.leave = t("{user} a quitté {server}.", "{user} left {server}.");
    }
    if (made.logs) db.cfg.logs.channelId = made.logs.id;
    if (made.vouches) db.cfg.vouch.channelId = made.vouches.id;
    if (made.levels) db.cfg.levels.channelId = made.levels.id;
    if (made.xp) db.cfg.levels.xpChannelId = made.xp.id;
    if (made.suggestions) db.cfg.suggest.channelId = made.suggestions.id;
    if (made.quiz) {
      Object.assign(db.cfg.autoquiz, { on: true, channelId: made.quiz.id, minutes: db.cfg.autoquiz.minutes || 30, nextAt: Date.now() + 60_000 });
    }
    if (made.counting) Object.assign(db.cfg.counting, { channelId: made.counting.id, n: 0, last: "" });
    if (made.scamalerts) db.cfg.scam.channelId = made.scamalerts.id;
    let extraNote = "";
    let pingsPosted = false;
    if (made.pings) {
      // the ping roles and their panel
      try {
        await makePingRoles(guild);
        const panel = await made.pings.send(pingPanelBody(guild));
        rememberPingPanel(panel);
        pingsPosted = true;
      } catch {
        extraNote += t("\n⚠️ Panel des rôles de ping non posté (permission « Gérer les rôles » ?) : `/pingroles panel` dans le salon des rôles.", "\n⚠️ Ping role panel not posted (Manage Roles permission?): `/pingroles panel` in the roles channel.");
      }
    }
    if (made.boosts) {
      // Discord's own boost messages go there
      await Promise.resolve(guild.setSystemChannel?.(made.boosts.id, "setup")).catch(() => {});
    }
    if (modelKey === "azari" && !db.setup.voiceItems.length) {
      try {
        const v = await makeVoices(guild, "full");
        extraNote += t(`\n🔊 ${v.channelsMade} salons vocaux créés${v.hubId ? ` : en rejoignant <#${v.hubId}>, chacun a son propre vocal` : ""}.`, `\n🔊 ${v.channelsMade} voice channels made${v.hubId ? `: joining <#${v.hubId}> gives everyone their own voice channel` : ""}.`);
      } catch {
        extraNote += t("\n⚠️ Vocaux non créés : `/setup voc-create`.", "\n⚠️ Voice channels not made: `/setup voc-create`.");
      }
    }
    if (made.rules) {
      await made.rules.send({ embeds: [embed().setTitle(t("📜 Règlement", "📜 Rules")).setDescription(t("1. Respecte tout le monde.\n2. Pas de spam ni de pub.\n3. Pas de contenu choquant.\n4. Écoute le staff.\n\n*Modifie ce message comme tu veux.*", "1. Respect everyone.\n2. No spam or ads.\n3. No shocking content.\n4. Listen to the staff.\n\n*Edit this message as you like.*"))] }).catch(() => {});
    }
    let levelRolesNote = "";
    if (modelKey !== "minimal" && !db.setup.levelRoles.length) {
      try {
        const n = await createLevelRoles(guild);
        levelRolesNote = t(`\n🏅 ${n} rôles de niveau créés (donnés automatiquement).`, `\n🏅 ${n} level roles created (given automatically).`);
      } catch (error) {
        save(true);
        console.error("⚠️ Level roles error:", error?.message || error);
        levelRolesNote = t("\n⚠️ Rôles de niveau non créés (il faut la permission « Gérer les rôles »). Essaie `/levels roles-create` ensuite.", "\n⚠️ Level roles not created (the Manage Roles permission is needed). Try `/levels roles-create` afterwards.");
      }
    }
    save(true);
    const list = db.setup.items.filter((x) => x.kind === "text").map((x) => `<#${x.id}>`).join(" ");
    return i.editReply(ok(t(`Salons créés : ${list}\nLa bienvenue, les logs, les niveaux et les suggestions sont déjà branchés${made.counting ? ", ainsi que le comptage" : ""}${made.quiz ? " et le quiz automatique" : ""}.${pingsPosted ? ` Le panel des rôles de ping est dans <#${made.pings.id}>.` : ""}${made.middleman ? ` Va dans <#${made.middleman.id}> et tape \`/panel\` pour poster le middleman.` : ""} Pour tout enlever : \`/setup delete\`${modelKey === "azari" ? " et \`/setup voc-delete\`" : ""}.${levelRolesNote}${extraNote}`, `Channels created: ${list}\nWelcome, logs and suggestions are already connected. To remove everything: \`/setup delete\`.${levelRolesNote}`)));
  }

  H.setup = async (i) => {
    if (need_perm(i, P.Administrator)) return;
    const sub = i.options.getSubcommand();
    if (sub === "create") return setupCreate(i);
    if (sub === "voc-create") return setupVocCreate(i);
    if (sub === "voc-delete") {
      if (!db.setup.voiceItems.length) return reply(i, no(t("Le bot n'a créé aucun vocal.", "The bot created no voice channels.")));
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId("tl:setup:vyes").setLabel(t("Oui, tout supprimer", "Yes, delete everything")).setEmoji("🗑️").setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId("tl:setup:vno").setLabel(t("Annuler", "Cancel")).setStyle(ButtonStyle.Secondary)
      );
      return i.reply({ flags: ephemeral, content: t(`⚠️ Je vais supprimer **${db.setup.voiceItems.length}** vocal(aux)/catégorie(s) créés par moi, et les vocaux perso en cours. Seulement ceux-là, rien d'autre. C'est irréversible.`, `⚠️ I will delete **${db.setup.voiceItems.length}** voice channel(s)/category(ies) I created, and the personal rooms in use. Only those, nothing else. This cannot be undone.`), components: [row] });
    }
    if (sub === "status") {
      const list = db.setup.items.filter((x) => x.kind === "text").map((x) => `<#${x.id}>`).join(" ");
      const voices = db.setup.voiceItems.filter((x) => x.kind === "voice").length;
      const parts = [list ? t(`Salons créés par le bot : ${list}`, `Channels created by the bot: ${list}`) : t("Salons : aucun.", "Channels: none."), voices ? t(`Vocaux créés par le bot : ${voices}`, `Voice channels created by the bot: ${voices}`) : t("Vocaux : aucun.", "Voice channels: none.")];
      return reply(i, parts.join("\n"));
    }
    if (sub === "delete") {
      if (!db.setup.items.length && !db.setup.levelRoles.length) return reply(i, no(t("Le bot n'a créé aucun salon.", "The bot created no channels.")));
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId("tl:setup:yes").setLabel(t("Oui, tout supprimer", "Yes, delete everything")).setEmoji("🗑️").setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId("tl:setup:no").setLabel(t("Annuler", "Cancel")).setStyle(ButtonStyle.Secondary)
      );
      return i.reply({
        flags: ephemeral,
        content: t(`⚠️ Je vais supprimer **${db.setup.items.length}** salon(s)/catégorie(s) et **${db.setup.levelRoles.length}** rôle(s) de niveau créés par moi. Seulement ceux-là, rien d'autre. C'est irréversible.`, `⚠️ I will delete **${db.setup.items.length}** channel(s)/category(ies) and **${db.setup.levelRoles.length}** level role(s) I created. Only those, nothing else. This cannot be undone.`),
        components: [row],
      });
    }
  };
  async function setupDeleteButton(i, answer) {
    if (!(i.memberPermissions?.has?.(P.Administrator) || i.member?.permissions?.has?.(P.Administrator))) return reply(i, no(t("Réservé aux administrateurs.", "Administrators only.")));
    if (answer !== "yes") return i.update({ content: t("Annulé.", "Cancelled."), components: [] });
    await i.update({ content: t("⏳ Suppression…", "⏳ Deleting…"), components: [] });
    let removed = 0;
    const ids = new Set(db.setup.items.map((x) => x.id));
    for (const item of [...db.setup.items].reverse()) {
      const channel = await i.guild.channels.fetch(item.id).catch(() => null);
      if (channel) {
        try {
          await channel.delete("setup delete");
          removed++;
        } catch {
          /* kept in the list below */
        }
      }
    }
    // forget the settings that pointed to a removed channel
    if (ids.has(db.cfg.welcome.channelId)) db.cfg.welcome.channelId = "";
    if (ids.has(db.cfg.welcome.leaveChannelId)) db.cfg.welcome.leaveChannelId = "";
    if (ids.has(db.cfg.vouch.channelId)) db.cfg.vouch.channelId = "";
    if (ids.has(db.cfg.logs.channelId)) db.cfg.logs.channelId = "";
    if (ids.has(db.cfg.suggest.channelId)) db.cfg.suggest.channelId = "";
    if (ids.has(db.cfg.levels.channelId)) db.cfg.levels.channelId = "";
    if (ids.has(db.cfg.levels.xpChannelId)) db.cfg.levels.xpChannelId = "";
    if (ids.has(db.cfg.autoquiz.channelId)) Object.assign(db.cfg.autoquiz, { on: false, channelId: "", nextAt: 0 });
    db.cfg.levels.ignored = db.cfg.levels.ignored.filter((c) => !ids.has(c));
    db.setup.items = [];
    const rolesRemoved = db.setup.levelRoles.length ? await removeLevelRoles(i.guild) : 0;
    save(true);
    return i.editReply({ content: ok(t(`${removed} salon(s) et catégorie(s) supprimé(s)${rolesRemoved ? `, ${rolesRemoved} rôle(s) de niveau` : ""}.`, `${removed} channel(s) and category(ies) deleted${rolesRemoved ? `, ${rolesRemoved} level role(s)` : ""}.`)), components: [] });
  }

  /* /help lists only the commands the person can use (the others are hidden from them in Discord too). */
  H.help = (i) => {
    const can = (flag) => !flag || Boolean(i.memberPermissions?.has?.(flag));
    const sections = [
      [t("📈 Niveaux", "📈 Levels"), "`/rank` `/leaderboard` `/quiz`"],
      [t("📈 Niveaux (staff)", "📈 Levels (staff)"), "`/levels` `/xp` `/autoquiz`", P.ManageGuild],
      [t("🛡️ Sécurité", "🛡️ Safety"), MM_ON ? "`/scamcheck` `/mmstats`" : "`/scamcheck`"],
      [t("⭐ Vouches (staff)", "⭐ Vouches (staff)"), "`/vouchadmin panel` `/vouchadmin salon` `/vouchadmin role` `/vouchadmin retirer` `/vouchadmin reset`", P.ManageGuild],
      [t("🖥️ Panneau d'administration", "🖥️ Admin dashboard"), "`/dashboard`", P.Administrator],
      [t("🎨 Couleurs des images", "🎨 Picture colours"), "`/theme`", P.ManageGuild],
      [t("🎨 Fonds des images", "🎨 Picture backgrounds"), "`/fonds mettre` `/fonds retirer` `/fonds apercu` `/fonds voir` · `/welcome style` `/welcome fond`", P.ManageGuild],
      [t("💾 Changer de serveur", "💾 Moving server"), "`/salons sauvegarder` `/salons enlever` `/salons enlever-roles` `/salons remettre` `/salons voir`", P.Administrator],
      [t("🔔 Rôles de ping (staff)", "🔔 Ping roles (staff)"), "`/pingroles panel` `/pingroles retirer` `/pingroles remettre` `/pingroles voir` `/pingroles roles` `/pingroles supprimer`", P.ManageRoles],
      [t("💜 Rôles supporters (staff)", "💜 Supporter roles (staff)"), "`/supporter tag` `/supporter statut` `/supporter salon` `/supporter voir` `/supporter verifier` `/supporter couper`", P.ManageRoles],
      [t("🎨 Emojis (staff)", "🎨 Emojis (staff)"), "`/emoji pack` `/emoji texte`", P.ManageGuildExpressions],
      [t("💰 Économie", "💰 Economy"), "`/coins solde` `/coins daily` `/coins payer` `/coins top` `/coins boutique` `/coins acheter`"],
      [t("🎮 Jeux", "🎮 Games"), "`/morpion` `/puissance4` `/invites`"],
      [t("⌨️ Préfixe", "⌨️ Prefix"), t(`Toutes les commandes marchent aussi avec **\`${db.cfg.prefix.char || "."}\`** : \`${db.cfg.prefix.char || "."}ban @membre raison\`, \`${db.cfg.prefix.char || "."}rank\`, \`${db.cfg.prefix.char || "."}casino slots 100\``, "Every command also works with the prefix.")],
      [t("📋 Staff", "📋 Staff"), "`/staff liste` · staff : `/staff promouvoir` `/staff retrograder` `/staff virer` `/staff historique`"],
      [t("📋 Recrutement (admin)", "📋 Recruitment (admin)"), "`/recrutement setup` `/recrutement conditions` `/recrutement question` `/recrutement recruteurs` `/recrutement ouvrir` `/recrutement fermer`", P.ManageGuild],
      [t("⭐ Vouches", "⭐ Vouches"), "`/vouch` `/vouches voir` `/vouches top`"],
      [t("🎰 Casino", "🎰 Casino"), "`/casino slots` `/casino blackjack` `/casino mines` `/casino plusoumoins` `/casino roue` `/casino roulette` `/casino des` `/casino pileouface` `/casino duel`"],
      [t("🎵 Musique", "🎵 Music"), "`/musique jouer` `/musique pause` `/musique passer` `/musique volume` `/musique file` `/musique stop`"],
      [t("🎉 Fun et outils", "🎉 Fun and tools"), "`/poll` `/suggest` `/8ball` `/coinflip` `/dice` `/avatar` `/userinfo` `/serverinfo` `/ping`"],
      [t("🔊 Ton vocal", "🔊 Your voice channel"), t("Rejoins « ➕ Créer ton vocal » : les boutons pour le gérer sont dans le chat du vocal", "Join \"➕ Create your voice\": the buttons to manage it are in the room's chat")],
      [t("🔨 Bannir", "🔨 Ban"), "`/ban` `/unban`", P.BanMembers],
      [t("🔨 Expulser", "🔨 Kick"), "`/kick`", P.KickMembers],
      [t("🔨 Sanctions", "🔨 Sanctions"), "`/timeout` `/untimeout` `/warn` `/warnings` `/clearwarns`", P.ModerateMembers],
      [t("🧹 Messages", "🧹 Messages"), "`/clear`", P.ManageMessages],
      [t("🔒 Salons", "🔒 Channels"), "`/lock` `/unlock` `/vocadmin create` `/vocadmin hub`", P.ManageChannels],
      [t("🎭 Rôles", "🎭 Roles"), "`/rolepanel`", P.ManageRoles],
      [t("⚙️ Réglages", "⚙️ Settings"), "`/welcome` `/giveaway` `/suggestions` `/logs` `/security` `/antilink` `/antispam` `/ticket` `/backup` `/pfp` `/ticketpanel` `/apps` `/traduction`", P.ManageGuild],
      [t("💳 PayPal (staff)", "💳 PayPal (staff)"), "`/paypal`", P.ManageMessages],
      [t("🛡️ Modération+", "🛡️ Moderation+"), "`/scam` `/antibadwords` `/commandsonly` `/tickets` `/ecoadmin` `/comptage` `/compteurs`", P.ManageGuild],
      [t("👑 Admin", "👑 Admin"), MM_ON ? "`/setup` `/reglement` `/panel` `/access` `/tiers`" : "`/setup` `/reglement`", P.Administrator],
    ];
    return i.reply({
      flags: ephemeral,
      // Discord allows 25 fields per embed: the list is split over several embeds when needed
      embeds: (() => {
        const fields = sections.filter((x) => can(x[2])).map(([name, value]) => ({ name, value }));
        const out = [];
        for (let k = 0; k < fields.length; k += 24) out.push(embed().addFields(fields.slice(k, k + 24)));
        if (out[0]) out[0].setTitle(t("🧰 Tes commandes", "🧰 Your commands"));
        return out.slice(0, 10);
      })(),
    });
  };

  /* logs and security settings */
  H.logs = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    if (i.options.getSubcommand() === "off") db.cfg.logs.channelId = "";
    else db.cfg.logs.channelId = i.channelId;
    save();
    return reply(i, ok(db.cfg.logs.channelId ? t("Les logs des tickets arriveront ici (rien d'autre).", "Ticket logs will go here (nothing else).") : t("Logs coupés.", "Logs off.")));
  };
  const SANCTIONS = () => ({ delete: t("supprimer seulement", "delete only"), warn: t("avertissement", "warning"), timeout: t("sourdine", "timeout"), kick: t("expulsion", "kick"), ban: t("bannissement", "ban") });
  const sanctionText = (c) => (c.action === "timeout" ? `${SANCTIONS().timeout} ${c.minutes} min` : SANCTIONS()[c.action] || c.action);
  const listOf = (ids, mark) => (ids.length ? ids.map((id) => `<${mark}${id}>`).join(" ") : t("aucun", "none"));
  const onOff = (v) => (v ? "✅" : "❌");
  const off0 = (n, unit = "") => (n ? `**${n}**${unit}` : t("illimité", "unlimited"));
  /* add when absent, remove when present: returns true when it was added */
  const toggle = (list, id) => {
    const k = list.indexOf(id);
    if (k >= 0) list.splice(k, 1);
    else list.push(id);
    return k < 0;
  };
  const cleanDomain = (raw) => String(raw || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split(/[/?#\s]/)[0];

  function linkStatus() {
    const s = db.cfg.security;
    const l = s.link;
    const mode = { off: t("❌ désactivé", "❌ off"), invites: t("✅ invitations Discord", "✅ Discord invites"), all: t("✅ tous les liens", "✅ all links") }[s.antiLink];
    return embed(0x3498db)
      .setTitle(t("🔗  Anti-liens", "🔗  Anti-links"))
      .addFields(
        { name: t("Mode", "Mode"), value: mode, inline: true },
        { name: t("Sanction", "Sanction"), value: sanctionText(l), inline: true },
        { name: t("GIF et images Discord", "GIFs and Discord images"), value: onOff(l.gifs), inline: true },
        { name: t("Sites autorisés", "Allowed sites"), value: l.domains.length ? l.domains.map((d) => `\`${d}\``).join(" ") : t("aucun", "none") },
        { name: t("Salons où les liens sont autorisés", "Channels where links are allowed"), value: listOf(l.channels, "#") },
        { name: t("Rôles autorisés", "Allowed roles"), value: listOf(l.roles, "@&") },
        { name: t("Message", "Message"), value: l.text || t("*par défaut*", "*default*") }
      )
      .setFooter({ text: t("Le staff (Gérer les messages) n'est jamais touché.", "Staff (Manage Messages) is never affected.") });
  }
  function spamStatus() {
    const s = db.cfg.security;
    const p = s.spam;
    return embed(0xe67e22)
      .setTitle(t("🔇  Anti-spam", "🔇  Anti-spam"))
      .addFields(
        { name: t("État", "State"), value: onOff(s.antiSpam), inline: true },
        { name: t("Limite", "Limit"), value: t(`**${p.messages}** messages en **${p.seconds}** s`, `**${p.messages}** messages in **${p.seconds}** s`), inline: true },
        { name: t("Sanction", "Sanction"), value: sanctionText(p), inline: true },
        { name: t("Supprimer les messages du spam", "Delete the spam messages"), value: onOff(p.clean), inline: true },
        { name: t("Mentions max", "Max mentions"), value: off0(p.mentions), inline: true },
        { name: t("Doublons max", "Max duplicates"), value: off0(p.duplicates), inline: true },
        { name: t("Majuscules max", "Max caps"), value: off0(p.caps, " %"), inline: true },
        { name: t("Emojis max", "Max emojis"), value: off0(p.emojis), inline: true },
        { name: t("Mots max", "Max words"), value: off0(p.words), inline: true },
        { name: t("Salons ignorés", "Ignored channels"), value: listOf(p.channels, "#") },
        { name: t("Rôles ignorés", "Ignored roles"), value: listOf(p.roles, "@&") }
      )
      .setFooter({ text: t("Le staff (Gérer les messages) n'est jamais touché.", "Staff (Manage Messages) is never affected.") });
  }
  const setSanction = (i, c) => {
    c.action = i.options.getString("sanction");
    const minutes = i.options.getInteger("minutes");
    if (minutes) c.minutes = minutes;
  };

  H.antilink = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    const s = db.cfg.security;
    const l = s.link;
    const sub = i.options.getSubcommand();
    let note = "";
    if (sub === "mode") s.antiLink = i.options.getString("mode");
    if (sub === "sanction") setSanction(i, l);
    if (sub === "gifs") l.gifs = i.options.getBoolean("actif");
    if (sub === "site") {
      const domain = cleanDomain(i.options.getString("site"));
      if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) return reply(i, no(t("Écris un site comme `youtube.com`.", "Write a site like `youtube.com`.")));
      if (!l.domains.includes(domain) && l.domains.length >= 50) return reply(i, no(t("50 sites maximum.", "50 sites maximum.")));
      note = toggle(l.domains, domain) ? t(`\`${domain}\` est autorisé.`, `\`${domain}\` is allowed.`) : t(`\`${domain}\` n'est plus autorisé.`, `\`${domain}\` is no longer allowed.`);
    }
    if (sub === "salon") {
      const id = i.options.getChannel?.("salon")?.id || i.channelId;
      note = toggle(l.channels, id) ? t(`Les liens sont autorisés dans <#${id}>.`, `Links are allowed in <#${id}>.`) : t(`Les liens ne sont plus autorisés dans <#${id}>.`, `Links are no longer allowed in <#${id}>.`);
    }
    if (sub === "role") {
      const id = i.options.getRole("role").id;
      note = toggle(l.roles, id) ? t(`<@&${id}> peut poster des liens.`, `<@&${id}> can post links.`) : t(`<@&${id}> ne peut plus poster de liens.`, `<@&${id}> can no longer post links.`);
    }
    if (sub === "message") l.text = String(i.options.getString("texte") || "").trim();
    if (sub === "reset") {
      s.antiLink = "off";
      s.link = defaults().cfg.security.link;
    }
    save();
    return i.reply({ content: sub === "status" ? undefined : ok(note || t("Anti-liens mis à jour.", "Anti-links updated.")), embeds: [linkStatus()], flags: ephemeral, allowedMentions: { parse: [] } });
  };
  H.antispam = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    const s = db.cfg.security;
    const p = s.spam;
    const sub = i.options.getSubcommand();
    let note = "";
    if (sub === "actif") s.antiSpam = i.options.getBoolean("actif");
    if (sub === "limite") {
      p.messages = i.options.getInteger("messages");
      p.seconds = i.options.getInteger("secondes");
    }
    if (sub === "sanction") setSanction(i, p);
    if (sub === "nettoyage") p.clean = i.options.getBoolean("actif");
    if (sub === "mentions") p.mentions = i.options.getInteger("max");
    if (sub === "doublons") p.duplicates = i.options.getInteger("max") === 1 ? 2 : i.options.getInteger("max"); // 1 would block every message
    if (sub === "emojis") p.emojis = i.options.getInteger("max");
    if (sub === "mots") {
      const n = i.options.getInteger("max");
      if (n && n < 5) return reply(i, no(t("Choisis 0 (illimité) ou au moins 5 mots.", "Pick 0 (unlimited) or at least 5 words.")));
      p.words = n;
    }
    if (sub === "majuscules") {
      const n = i.options.getInteger("pourcent");
      if (n && n < 50) return reply(i, no(t("Choisis 0 (illimité) ou entre 50 et 100 %.", "Pick 0 (unlimited) or between 50 and 100%.")));
      p.caps = n;
    }
    if (sub === "salon") {
      const id = i.options.getChannel?.("salon")?.id || i.channelId;
      note = toggle(p.channels, id) ? t(`<#${id}> est ignoré par l'anti-spam.`, `<#${id}> is ignored by the anti-spam.`) : t(`<#${id}> n'est plus ignoré.`, `<#${id}> is no longer ignored.`);
    }
    if (sub === "role") {
      const id = i.options.getRole("role").id;
      note = toggle(p.roles, id) ? t(`<@&${id}> est ignoré par l'anti-spam.`, `<@&${id}> is ignored by the anti-spam.`) : t(`<@&${id}> n'est plus ignoré.`, `<@&${id}> is no longer ignored.`);
    }
    if (sub === "reset") {
      s.antiSpam = false;
      s.spam = defaults().cfg.security.spam;
    }
    save();
    return i.reply({ content: sub === "status" ? undefined : ok(note || t("Anti-spam mis à jour.", "Anti-spam updated.")), embeds: [spamStatus()], flags: ephemeral, allowedMentions: { parse: [] } });
  };
  H.security = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    const s = db.cfg.security;
    if (i.options.getSubcommand() === "antiraid") s.antiRaid = i.options.getBoolean("actif");
    save();
    return i.reply({
      content: `🛡️ ${t("Anti-raid", "Anti-raid")} ${onOff(s.antiRaid)}  ·  ${t("réglages détaillés : `/antilink` et `/antispam`", "detailed settings: `/antilink` and `/antispam`")}`,
      embeds: [linkStatus(), spamStatus()],
      flags: ephemeral,
      allowedMentions: { parse: [] },
    });
  };

  /* ---------- translation in tickets: English -> French and French -> English, in small grey text under the message ---------- */
  const TICKET_TOPICS = ["mm-ticket:", "ct-ticket:", "ix-ticket:", "app-ticket:", "tk-ticket:", "rc-ticket:"];
  const isTicket = (channel) => TICKET_TOPICS.some((p) => String(channel?.topic || "").startsWith(p));
  /* Google's free endpoint: detects the language and translates. Returns { lang, text } or null. */
  let translateWarnAt = 0;
  const pause = (ms) => new Promise((r) => setTimeout(r, ms).unref?.());
  const getJson = async (url) => {
    const res = await fetch(url, { signal: AbortSignal.timeout?.(5000), headers: { "User-Agent": "Mozilla/5.0" } }).catch(() => null);
    if (!res) return { status: "network" };
    if (!res.ok) return { status: res.status };
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  /* Several free services: when one is blocked or slow (Google limits hosting IPs), the next one is used. Each returns { lang, text } or null. */
  const TRANSLATORS = [
    {
      name: "Google",
      run: async (q, tl, sl) => {
        const r = await getJson(`https://translate.googleapis.com/translate_a/single?client=gtx&sl=${sl}&tl=${tl}&dt=t&q=${encodeURIComponent(q)}`);
        const out = (r.data?.[0] || []).map((p) => p?.[0] || "").join("");
        return { status: r.status, result: out ? { lang: String(r.data?.[2] || sl), text: out } : null };
      },
    },
    {
      name: "Google (2)",
      run: async (q, tl, sl) => {
        const r = await getJson(`https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=${sl}&tl=${tl}&q=${encodeURIComponent(q)}`);
        const first = Array.isArray(r.data) ? r.data[0] : null;
        const text = Array.isArray(first) && typeof first[0] === "string" ? first[0] : typeof first === "string" ? first : "";
        const lang = Array.isArray(first) ? first[1] : sl;
        return { status: r.status, result: text ? { lang: String(lang || sl), text } : null };
      },
    },
    {
      name: "Lingva",
      run: async (q, tl, sl) => {
        const r = await getJson(`https://lingva.ml/api/v1/${sl}/${tl}/${encodeURIComponent(q)}`);
        return { status: r.status, result: r.data?.translation ? { lang: String(r.data?.info?.detectedSource || sl), text: r.data.translation } : null };
      },
    },
    {
      name: "MyMemory",
      run: async (q, tl, sl) => {
        const from = sl === "auto" ? (looksFrench(q) ? "fr" : "en") : sl; // MyMemory cannot detect: a simple guess
        if (from === tl) return { status: 200, result: { lang: from, text: q } };
        const r = await getJson(`https://api.mymemory.translated.net/get?q=${encodeURIComponent(q)}&langpair=${from}|${tl}`);
        const text = r.data?.responseData?.translatedText;
        return { status: r.status, result: text && r.data?.responseStatus === 200 ? { lang: from, text } : null };
      },
    },
  ];
  const FR_HINTS = /[éèêàùçâîôûœ]|\b(je|tu|il|elle|nous|vous|est|suis|pas|les|des|une|pour|avec|merci|oui|non|quoi|veux|faire|stp|slt|cv|tkt|jsp)\b/i;
  const looksFrench = (q) => FR_HINTS.test(q);
  const translatorDown = new Map(); // name -> until (a blocked service is skipped for a while)
  let translatorFirst = 0; // the last service that worked is tried first
  /* Returns { lang, text } or null. */
  async function googleTranslate(text, target, source = "auto") {
    const order = TRANSLATORS.map((_, k) => (translatorFirst + k) % TRANSLATORS.length);
    const failures = [];
    for (const k of order) {
      const tr = TRANSLATORS[k];
      if ((translatorDown.get(tr.name) || 0) > Date.now()) continue;
      const r = await tr.run(text, target, source).catch(() => ({ status: "error" }));
      if (r.result) {
        translatorFirst = k;
        return r.result;
      }
      failures.push(`${tr.name}: ${r.status}`);
      if (r.status === 429 || r.status === 403 || r.status === "network" || r.status >= 500) translatorDown.set(tr.name, Date.now() + 30_000);
    }
    if (Date.now() - translateWarnAt > 60_000) {
      translateWarnAt = Date.now();
      console.error(`⚠️ Translation: no service answered (${failures.join(", ") || "all paused"}).`);
    }
    return null;
  }
  /* One translation at a time per ticket (the order is kept), different tickets in parallel. */
  const translateChains = new Map();
  function translateTicket(message) {
    const key = message.channel?.id || "x";
    const job = (translateChains.get(key) || Promise.resolve()).then(() => translateOne(message));
    const tail = job.catch(() => {});
    translateChains.set(key, tail);
    tail.then(() => translateChains.get(key) === tail && translateChains.delete(key));
    return job;
  }
  const translateCache = new Map(); // same text -> same translation, no request
  /* French SMS words Google does not know: written out before translating */
  const FR_SLANG = { slt: "salut", cv: "ça va", cc: "coucou", tkt: "t'inquiète", jsp: "je sais pas", jpp: "j'en peux plus", stp: "s'il te plaît", svp: "s'il vous plaît", dsl: "désolé", bcp: "beaucoup", pk: "pourquoi", pq: "pourquoi", psk: "parce que", pcq: "parce que", frr: "frère", wsh: "wesh", mdr: "mdr", ptdr: "mdr", ajd: "aujourd'hui", auj: "aujourd'hui", rdv: "rendez-vous", bjr: "bonjour", bsr: "bonsoir", dac: "d'accord", dak: "d'accord", oklm: "tranquille", tjrs: "toujours", tjr: "toujours", qlq: "quelqu'un", qqn: "quelqu'un", ya: "il y a", jte: "je te", chui: "je suis", chuis: "je suis", jvais: "je vais", jveux: "je veux", tu: "tu", c: "c'est", g: "j'ai", t: "t'es", ui: "oui", nn: "non", wtf: "wtf" };
  const SLANG_HINT = new Set(["slt", "cv", "cc", "tkt", "jsp", "jpp", "stp", "svp", "dsl", "bcp", "pk", "pq", "psk", "pcq", "frr", "wsh", "mdr", "ptdr", "ajd", "auj", "bjr", "bsr", "dac", "dak", "tjrs", "tjr", "qlq", "qqn", "jte", "chui", "chuis", "jvais", "jveux", "nn"]);
  const EN_WORDS = new Set(["the", "is", "are", "of", "my", "you", "your", "i", "i'm", "a", "an", "to", "and", "it", "this", "that", "what", "do", "did", "can", "have", "with", "for", "in", "on", "me", "we", "he", "she", "they", "was", "will", "just", "please", "send", "give"]);
  const expandSlang = (text) => {
    if (text.toLowerCase().split(/[^\p{L}']+/u).some((w) => EN_WORDS.has(w))) return null; // an English sentence: "cv" is a CV there
    let hit = false;
    const out = text.replace(/[\p{L}']+/gu, (w) => {
      const k = w.toLowerCase();
      if (SLANG_HINT.has(k)) hit = true;
      return FR_SLANG[k] && SLANG_HINT.has(k) ? FR_SLANG[k] : w;
    });
    return hit ? out : null;
  };
  async function translateOne(message) {
    if (!db.cfg.translate.on || message.author?.bot || !message.guild || !isTicket(message.channel)) return false;
    // what is worth translating: words, not only links, mentions, emojis or numbers
    const clean = String(message.content || "").replace(/https?:\/\/\S+/g, " ").replace(/<a?:\w+:\d+>|<[@#][!&]?\d+>/g, " ").trim();
    if ((clean.match(/\p{L}/gu) || []).length < 2) return false;
    const text = clean.slice(0, 1500);
    const norm = (x) => String(x || "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    const changed = (r) => r?.text && norm(r.text) !== norm(text);
    let pair = translateCache.get(text);
    const slang = !pair && expandSlang(text);
    if (slang) {
      // French SMS words: it is French
      const r = await googleTranslate(slang, "en", "fr");
      if (changed(r)) pair = { from: "fr", result: r };
    }
    if (!pair) {
      // both directions at the same time: one wait instead of two
      const [toFr, toEn] = await Promise.all([googleTranslate(text, "fr"), googleTranslate(text, "en")]);
      const lang = (toFr || toEn)?.lang.split("-")[0] || "";
      if (!lang) return false;
      if (lang === "fr" && changed(toEn)) pair = { from: "fr", result: toEn };
      else if (lang === "en" && changed(toFr)) pair = { from: "en", result: toFr };
      else {
        // short messages and slang are often read as another language ("repond", "mdr"...): try it as French, then as English
        const asFr = await googleTranslate(text, "en", "fr");
        if (changed(asFr)) pair = { from: "fr", result: asFr };
        else {
          const asEn = await googleTranslate(text, "fr", "en");
          if (changed(asEn)) pair = { from: "en", result: asEn };
        }
      }
      if (!pair) return false; // the same in both languages ("ok", "yo", a name...): nothing to show
      translateCache.set(text, pair);
      if (translateCache.size > 500) translateCache.delete(translateCache.keys().next().value);
    }
    const from = pair.from;
    const result = pair.result;
    const to = from === "fr" ? "EN" : "FR";
    if (!result.text) return false;
    const lines = result.text.split(/\n+/).filter((l) => l.trim()).slice(0, 20);
    const body = lines.map((l, k) => `-# ${k ? "" : `🌐 ${from.toUpperCase()} → ${to} · `}${l.trim()}`).join("\n").slice(0, 1900);
    await message.reply({ content: body, allowedMentions: { parse: [], repliedUser: false }, flags: MessageFlags.SuppressNotifications }).catch((error) => console.error("⚠️ Translation reply:", error?.message || error));
    return true;
  }
  H.traduction = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    if (i.options.getSubcommand?.() === "test") {
      await i.deferReply({ flags: ephemeral });
      const lines = [];
      for (const tr of TRANSLATORS) {
        const t0 = Date.now();
        const r = await tr.run("je veux faire l'index", "en", "auto").catch(() => ({ status: "error" }));
        lines.push(`${r.result ? "✅" : "❌"} **${tr.name}** · ${r.result ? `« ${r.result.text} »` : t(`ne répond pas (${r.status})`, `no answer (${r.status})`)} · ${Date.now() - t0} ms`);
      }
      translatorDown.clear();
      return i.editReply(`🌐 ${t("Test de traduction depuis l'hébergeur", "Translation test from the host")}\n${lines.join("\n")}\n-# ${t("Le bot utilise le premier service qui marche.", "The bot uses the first service that works.")}`);
    }
    db.cfg.translate.on = i.options.getBoolean("actif");
    save();
    return reply(i, ok(db.cfg.translate.on ? t("🌐 Traduction FR ⇄ EN activée dans les tickets.", "🌐 FR ⇄ EN translation turned on in tickets.") : t("🌐 Traduction coupée.", "🌐 Translation turned off.")));
  };

  /* ---------- rules: the server is hidden until the person presses "I accept" ---------- */
  const RULES = [
    ["Respect", "Respectez tous les membres. Les insultes, provocations et discriminations sont interdites."],
    ["Spam & Flood", "Le spam, le flood, les mentions abusives et les messages répétitifs sont interdits."],
    ["Publicité", "Toute publicité sans autorisation du staff est interdite."],
    ["Arnaques", "Les arnaques, fausses preuves et tentatives de vol sont strictement interdites."],
    ["Middleman", "Utilisez les salons prévus pour les transactions et vérifiez toujours l’identité du Middleman."],
    ["Trading", "Les échanges doivent être effectués dans les salons appropriés. Toute tentative de scam sera sanctionnée."],
    ["Giveaways", "Toute tentative de triche ou de manipulation des concours est interdite."],
    ["Staff", "Respectez les décisions du staff. En cas de problème, ouvrez un ticket."],
    ["Confidentialité", "Le partage d’informations personnelles sans autorisation est interdit."],
    ["Sanctions", "Tout non-respect du règlement peut entraîner un avertissement, un mute, un kick ou un bannissement."],
  ];
  const RULES_DEFAULT = () => ({
    title: "📜・RÈGLEMENT — AZARI",
    body: RULES.map(([title, text], k) => `**${k + 1}.・${title}**\n${text}`).join("\n\n"),
    end: "💜 En rejoignant **Azari**, vous acceptez automatiquement ce règlement.\n\nBon séjour parmi nous !",
    button: "J'accepte le règlement",
    color: "#9b59b6",
  });
  const rulesText = () => ({ ...RULES_DEFAULT(), ...(db.cfg.rules.text || {}) });
  function rulesPanel() {
    const x = rulesText();
    const color = /^#?[0-9a-f]{6}$/i.test(x.color) ? parseInt(x.color.replace("#", ""), 16) : 0x9b59b6;
    const description = [x.body, x.end ? `━━━━━━━━━━━━━━━━━━━━\n\n${x.end}` : ""].filter(Boolean).join("\n\n");
    const e = embed(color)
      .setDescription(description.slice(0, 4096))
      .setFooter({ text: db.cfg.rules.on ? t("Appuie sur le bouton pour accéder au serveur.", "Press the button to access the server.") : t("Merci de respecter ces règles 💜", "Please follow these rules 💜") });
    if (x.title) e.setTitle(x.title.slice(0, 256));
    if (!db.cfg.rules.on) return { embeds: [e], components: [] }; // just the rules: nothing to accept
    const row = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId("tl:rules").setLabel((x.button || t("J'accepte le règlement", "I accept the rules")).slice(0, 80)).setEmoji("✅").setStyle(ButtonStyle.Success));
    return { embeds: [e], components: [row] };
  }
  /* The posted panel shows the new text at once. */
  async function refreshRulesPanel(guild) {
    const r = db.cfg.rules;
    if (!r.channelId || !r.msgId) return false;
    const ch = await Promise.resolve(guild.channels.fetch(r.channelId)).catch(() => null);
    const msg = await Promise.resolve(ch?.messages?.fetch?.(r.msgId)).catch(() => null);
    if (!msg) return false;
    return Promise.resolve(msg.edit(rulesPanel())).then(() => true).catch(() => false);
  }
  function rulesModal() {
    const x = rulesText();
    const input = (id, label, style, value, max, required) => new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(style).setRequired(required).setMaxLength(max).setValue(String(value || "").slice(0, max)));
    return new ModalBuilder()
      .setCustomId("tl:rulesm")
      .setTitle(t("Modifier le règlement", "Edit the rules"))
      .addComponents(
        input("title", t("Titre (vide = sans titre)", "Title (empty = no title)"), TextInputStyle.Short, x.title, 256, false),
        input("body", t("Les règles (texte libre, **gras** possible)", "The rules (free text, **bold** works)"), TextInputStyle.Paragraph, x.body, 3500, true),
        input("end", t("Message de fin (vide = aucun)", "Closing message (empty = none)"), TextInputStyle.Paragraph, x.end, 500, false),
        input("button", t("Texte du bouton", "Button text"), TextInputStyle.Short, x.button, 80, true),
        input("color", t("Couleur (ex : #9b59b6)", "Colour (e.g. #9b59b6)"), TextInputStyle.Short, x.color, 7, false)
      );
  }
  async function rulesModalSubmit(i) {
    if (!i.memberPermissions?.has?.(P.Administrator)) return reply(i, no(t("Réservé aux administrateurs.", "Administrators only.")));
    const get = (k) => String(i.fields.getTextInputValue(k) || "").trim();
    const color = get("color");
    if (color && !/^#?[0-9a-f]{6}$/i.test(color)) return reply(i, no(t("Couleur invalide : écris par exemple `#9b59b6`. Rien n'a été changé.", "Invalid colour: write for example `#9b59b6`. Nothing was changed.")));
    const body = get("body");
    if (!body) return reply(i, no(t("Le texte des règles ne peut pas être vide.", "The rules text cannot be empty.")));
    db.cfg.rules.text = { title: get("title"), body, end: get("end"), button: get("button") || RULES_DEFAULT().button, color: color ? `#${color.replace("#", "").toLowerCase()}` : RULES_DEFAULT().color };
    save(true);
    const updated = await refreshRulesPanel(i.guild);
    return i.reply({ content: ok(updated ? t("Règlement modifié : le panel est déjà à jour.", "Rules changed: the panel is already up to date.") : t("Règlement modifié. Il sera affiché au prochain `/reglement setup`.", "Rules changed. It will be shown on the next `/reglement setup`.")), ...rulesPanel(), components: [], flags: ephemeral });
  }
  async function rulesAccept(i) {
    const r = db.cfg.rules;
    const role = r.roleId ? await Promise.resolve(i.guild.roles.fetch?.(r.roleId)).catch(() => null) : null;
    if (!r.on) return reply(i, ok(t("Merci d'avoir lu le règlement 💜", "Thanks for reading the rules 💜")));
    if (!role) return reply(i, no(t("Le règlement n'est pas configuré. Préviens le staff.", "The rules are not set up. Tell the staff.")));
    if (i.member?.roles?.cache?.has?.(role.id)) return reply(i, ok(t("Tu as déjà accepté le règlement 👍", "You already accepted the rules 👍")));
    try {
      await i.member.roles.add(role.id, "rules accepted");
    } catch (error) {
      console.error("⚠️ Rules role:", error?.message || error);
      return reply(i, no(t("Je n'ai pas pu te donner l'accès. Préviens le staff (mon rôle doit être au-dessus du rôle vérifié).", "I could not give you access. Tell the staff (my role must be above the verified role).")));
    }
    return reply(i, ok(t("Merci ! Tu as accepté le règlement : bienvenue sur **Azari** 💜", "Thanks! You accepted the rules: welcome to **Azari** 💜")));
  }
  H.reglement = async (i) => {
    if (need_perm(i, P.Administrator)) return;
    const sub = i.options.getSubcommand();
    const r = db.cfg.rules;
    const guild = i.guild;
    const everyone = guild.roles.everyone;
    if (sub === "modifier") return i.showModal(rulesModal());
    if (sub === "apercu") return i.reply({ content: t("👀 Aperçu (le bouton ne fait rien ici) :", "👀 Preview (the button does nothing here):"), ...rulesPanel(), components: [], flags: ephemeral });
    if (sub === "defaut") {
      r.text = null;
      save(true);
      const updated = await refreshRulesPanel(guild);
      return reply(i, ok(t(`Texte d'origine remis.${updated ? " Le panel est à jour." : ""}`, `Original text back.${updated ? " The panel is up to date." : ""}`)));
    }
    if (sub === "status") {
      return reply(i, r.on ? t(`📜 Règlement **actif** dans <#${r.channelId}> · rôle donné : <@&${r.roleId}>`, `📜 Rules **on** in <#${r.channelId}> · role given: <@&${r.roleId}>`) : t("📜 Règlement **désactivé**. `/reglement setup` dans le salon du règlement.", "📜 Rules **off**. `/reglement setup` in the rules channel."));
    }
    if (sub === "poster") {
      const ch = i.options.getChannel?.("salon") || i.channel;
      const m = await Promise.resolve(ch?.send?.(rulesPanel())).catch(() => null);
      if (m && !r.on) {
        r.channelId = ch.id;
        r.msgId = m.id;
        save(true);
      }
      return reply(i, m ? ok(t(`Règlement posté dans ${ch}${r.on ? "" : " (sans bouton : personne n'a besoin de l'accepter)"}.`, `Rules posted in ${ch}.`)) : no(t("Je n'ai pas pu poster ici.", "I could not post here.")));
    }
    if (sub === "off") {
      if (!r.on) {
        const updated = await refreshRulesPanel(guild);
        return reply(i, ok(t(`Le règlement n'a déjà pas besoin d'être accepté : tout le monde voit le serveur.${updated ? " Le bouton a été retiré du message." : ""}`, "The rules are already off.")));
      }
      await i.deferReply({ flags: ephemeral });
      if (r.everyoneSaw) await everyone.setPermissions?.(everyone.permissions.add(P.ViewChannel), "rules off").catch(() => {});
      // the channels opened to the verified role are given back to everyone
      for (const id of r.opened) {
        const ch = await Promise.resolve(guild.channels.fetch(id)).catch(() => null);
        if (!ch) continue;
        await ch.permissionOverwrites.edit(everyone.id, { ViewChannel: true }).catch(() => {});
        await ch.permissionOverwrites.delete?.(r.roleId).catch(() => {});
      }
      r.on = false;
      r.opened = [];
      save(true);
      await refreshRulesPanel(guild); // the button goes, the rules stay
      return i.editReply(ok(t("Plus besoin d'accepter le règlement : tout le monde voit le serveur. Le message du règlement reste, sans bouton. (Le rôle vérifié est gardé.)", "Rules off: everyone sees the server again. (The verified role is kept.)")));
    }
    // setup
    await i.deferReply({ flags: ephemeral });
    const picked = i.options.getChannel?.("salon");
    const channel = picked ? (await Promise.resolve(guild.channels.fetch(picked.id)).catch(() => null)) || picked : i.channel;
    if (!channel?.send || !channel.permissionOverwrites) return i.editReply(no(t("Choisis un salon textuel pour le règlement.", "Pick a text channel for the rules.")));
    const chosen = i.options.getRole?.("role");
    if (chosen && (chosen.id === everyone.id || chosen.managed)) return i.editReply(no(t("Ce rôle ne peut pas être donné (choisis un rôle normal, pas @everyone ni le rôle d'un bot).", "This role cannot be given (pick a normal role, not @everyone nor a bot role).")));
    const oldRoleId = r.roleId;
    let role = chosen ? (await Promise.resolve(guild.roles.fetch?.(chosen.id)).catch(() => null)) || chosen : r.roleId ? await Promise.resolve(guild.roles.fetch?.(r.roleId)).catch(() => null) : null;
    try {
      if (!role) role = await guild.roles.create({ name: "✅ Vérifié", permissions: [P.ViewChannel], hoist: false, mentionable: false, reason: "rules" });
      else if (!role.permissions?.has?.(P.ViewChannel)) await role.setPermissions(role.permissions.add(P.ViewChannel), "rules: this role sees the server");
    } catch (error) {
      console.error("⚠️ Rules role:", error?.message || error);
      return i.editReply(no(chosen ? t(`Je n'ai pas pu régler <@&${chosen.id}> : mon rôle doit être **au-dessus** de lui et j'ai besoin de « Gérer les rôles ».`, `I could not set <@&${chosen.id}>: my role must be **above** it and I need Manage Roles.`) : t("Je n'ai pas pu créer le rôle vérifié (il me faut « Gérer les rôles »).", "I could not create the verified role (I need Manage Roles).")));
    }
    r.roleId = role.id;
    // channels opened before to the old role: opened to the new one too
    if (oldRoleId && oldRoleId !== role.id) for (const id of r.opened) {
      const ch = await Promise.resolve(guild.channels.fetch(id)).catch(() => null);
      await ch?.permissionOverwrites?.edit?.(role.id, { ViewChannel: true }).catch(() => {});
    }
    // 1) the rules channel: everyone reads it, nobody writes
    try {
      await channel.permissionOverwrites.edit(everyone.id, { ViewChannel: true, ReadMessageHistory: true, SendMessages: false, AddReactions: false }, { reason: "rules" });
    } catch (error) {
      console.error("⚠️ Rules channel:", error?.message || error);
      return i.editReply(no(t("Je n'ai pas pu régler ce salon (il me faut « Gérer les salons » et « Gérer les rôles »).", "I could not set this channel (I need Manage Channels and Manage Roles).")));
    }
    // the bot keeps seeing everything
    await Promise.resolve(guild.members.me?.roles?.add?.(role.id, "rules: the bot")).catch(() => {});
    // 2) the members already here keep their access
    let given = 0;
    if (i.options.getBoolean("membres_actuels") !== false) {
      const all = await Promise.resolve(guild.members.fetch()).catch(() => null);
      for (const m of all?.values?.() || []) {
        if (m.user?.bot || m.roles?.cache?.has?.(role.id)) continue;
        if (await Promise.resolve(m.roles.add(role.id, "rules: already a member")).then(() => true).catch(() => false)) given++;
      }
    }
    // 3) channels open to everyone by their own setting are opened to the verified role instead
    const opened = [];
    for (const ch of guild.channels.cache?.values?.() || []) {
      if (ch.id === channel.id) continue;
      const ow = ch.permissionOverwrites?.cache?.get?.(everyone.id);
      if (!ow?.allow?.has?.(P.ViewChannel)) continue;
      const done = await Promise.resolve(ch.permissionOverwrites.edit(everyone.id, { ViewChannel: null }))
        .then(() => ch.permissionOverwrites.edit(role.id, { ViewChannel: true }))
        .then(() => true)
        .catch(() => false);
      if (done) opened.push(ch.id);
    }
    // 4) @everyone stops seeing the server; the verified role sees it
    r.everyoneSaw = r.on ? r.everyoneSaw : Boolean(everyone.permissions?.has?.(P.ViewChannel));
    try {
      if (everyone.permissions?.has?.(P.ViewChannel)) await everyone.setPermissions(everyone.permissions.remove(P.ViewChannel), "rules");
    } catch (error) {
      console.error("⚠️ Rules everyone:", error?.message || error);
      return i.editReply(no(t("Je n'ai pas pu modifier @everyone (il me faut « Gérer les rôles »).", "I could not change @everyone (I need Manage Roles).")));
    }
    // 5) the panel (an old one is removed)
    if (r.channelId && r.msgId) {
      const old = await Promise.resolve(guild.channels.fetch(r.channelId)).catch(() => null);
      const msg = await Promise.resolve(old?.messages?.fetch?.(r.msgId)).catch(() => null);
      await msg?.delete?.().catch(() => {});
    }
    r.on = true; // the panel gets its button
    const message = await channel.send(rulesPanel());
    Object.assign(r, { on: true, channelId: channel.id, msgId: message?.id || "", opened: [...new Set([...r.opened, ...opened])] });
    save(true);
    return i.editReply(
      ok(
        t(
          `Règlement en place dans <#${channel.id}>.\n• Les nouveaux ne voient que ce salon tant qu'ils n'ont pas appuyé sur le bouton.\n• Rôle donné en acceptant : <@&${role.id}>\n• ${given} membre(s) déjà présent(s) ont reçu l'accès.${opened.length ? `\n• ${opened.length} salon(s) ouverts à tous ont été ouverts au rôle vérifié à la place.` : ""}`,
          `Rules set in <#${channel.id}>.\n• Newcomers only see this channel until they press the button.\n• Role given on accept: <@&${role.id}>\n• ${given} member(s) already here got access.${opened.length ? `\n• ${opened.length} channel(s) open to everyone were opened to the verified role instead.` : ""}`
        )
      )
    );
  };

  /* ---------- economy ---------- */
  const coinsOf = (id) => db.coins[id] || 0;
  const addCoins = (id, n) => {
    db.coins[id] = Math.max(0, coinsOf(id) + Math.round(n));
    save();
    return db.coins[id];
  };
  const fmtCoins = (n) => `${Number(n).toLocaleString("fr-FR")} 🪙`;
  H.coins = async (i) => {
    const sub = i.options.getSubcommand();
    const eco = db.cfg.eco;
    if (sub === "solde") {
      const user = i.options.getUser("membre") || i.user;
      return i.reply({ embeds: [embed(0xf1c40f).setAuthor({ name: user.username, iconURL: user.displayAvatarURL?.() || undefined }).setDescription(t(`💰 **${fmtCoins(coinsOf(user.id))}**`, `💰 **${fmtCoins(coinsOf(user.id))}**`))], allowedMentions: { parse: [] } });
    }
    if (sub === "daily") {
      const d = db.daily[i.user.id] || { at: 0, streak: 0 };
      const now = Date.now();
      if (now - d.at < 20 * 3_600_000) return reply(i, no(t(`Déjà récupéré. Reviens <t:${Math.floor((d.at + 20 * 3_600_000) / 1000)}:R>.`, `Already claimed. Come back <t:${Math.floor((d.at + 20 * 3_600_000) / 1000)}:R>.`)));
      const streak = now - d.at < 48 * 3_600_000 ? d.streak + 1 : 1;
      const base = eco.dailyMin + Math.floor(Math.random() * (eco.dailyMax - eco.dailyMin + 1));
      const gain = base + Math.min(streak - 1, 10) * 20;
      db.daily[i.user.id] = { at: now, streak };
      addCoins(i.user.id, gain);
      return i.reply({ embeds: [embed(0x57f287).setTitle(t("🎁  Daily", "🎁  Daily")).setDescription(t(`+**${fmtCoins(gain)}** · série de **${streak}** jour(s) 🔥\nSolde : **${fmtCoins(coinsOf(i.user.id))}**`, `+**${fmtCoins(gain)}** · **${streak}** day streak 🔥\nBalance: **${fmtCoins(coinsOf(i.user.id))}**`))] });
    }
    if (sub === "payer") {
      const user = i.options.getUser("membre");
      const n = i.options.getInteger("montant");
      if (user.id === i.user.id || user.bot) return reply(i, no(t("Impossible.", "Not possible.")));
      if (coinsOf(i.user.id) < n) return reply(i, no(t(`Tu n'as que ${fmtCoins(coinsOf(i.user.id))}.`, `You only have ${fmtCoins(coinsOf(i.user.id))}.`)));
      addCoins(i.user.id, -n);
      addCoins(user.id, n);
      return i.reply({ content: t(`💸 <@${i.user.id}> a donné **${fmtCoins(n)}** à <@${user.id}>.`, `💸 <@${i.user.id}> gave **${fmtCoins(n)}** to <@${user.id}>.`), allowedMentions: { users: [user.id] } });
    }
    if (sub === "top") {
      const rows = Object.entries(db.coins).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).slice(0, 10);
      const medal = ["🥇", "🥈", "🥉"];
      return i.reply({ embeds: [embed(0xf1c40f).setTitle(t("💰  Les plus riches", "💰  The richest")).setDescription(rows.length ? rows.map(([id, n], k) => `${medal[k] || `**${k + 1}.**`} <@${id}> · ${fmtCoins(n)}`).join("\n") : t("*Personne n'a de pièces.*", "*Nobody has coins.*"))], allowedMentions: { parse: [] } });
    }
    if (sub === "boutique") {
      return i.reply({ embeds: [embed(0x9b59b6).setTitle(t("🛒  Boutique", "🛒  Shop")).setDescription(eco.shop.length ? eco.shop.map((x, k) => `**${k + 1}.** <@&${x.roleId}> · ${fmtCoins(x.price)}`).join("\n") + t("\n\n`/coins acheter numero:…`", "\n\n`/coins acheter numero:…`") : t("*La boutique est vide.*", "*The shop is empty.*")).setFooter({ text: t(`Ton solde : ${coinsOf(i.user.id)} pièces`, `Your balance: ${coinsOf(i.user.id)} coins`) })], flags: ephemeral, allowedMentions: { parse: [] } });
    }
    if (sub === "acheter") {
      const item = eco.shop[i.options.getInteger("numero") - 1];
      if (!item) return reply(i, no(t("Ce numéro n'existe pas : regarde `/coins boutique`.", "This number does not exist: see `/coins boutique`.")));
      if (i.member?.roles?.cache?.has?.(item.roleId)) return reply(i, no(t("Tu as déjà ce rôle.", "You already have this role.")));
      if (coinsOf(i.user.id) < item.price) return reply(i, no(t(`Il te faut ${fmtCoins(item.price)}, tu as ${fmtCoins(coinsOf(i.user.id))}.`, `You need ${fmtCoins(item.price)}, you have ${fmtCoins(coinsOf(i.user.id))}.`)));
      try {
        await i.member.roles.add(item.roleId, "shop");
      } catch {
        return reply(i, no(t("Je n'ai pas pu te donner le rôle (mon rôle doit être au-dessus). Tu n'as pas payé.", "I could not give you the role (my role must be above it). You did not pay.")));
      }
      addCoins(i.user.id, -item.price);
      return reply(i, ok(t(`Tu as acheté <@&${item.roleId}> pour ${fmtCoins(item.price)} ! Solde : ${fmtCoins(coinsOf(i.user.id))}`, `You bought <@&${item.roleId}> for ${fmtCoins(item.price)}! Balance: ${fmtCoins(coinsOf(i.user.id))}`)));
    }
  };
  H.ecoadmin = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    const sub = i.options.getSubcommand();
    const eco = db.cfg.eco;
    if (sub === "donner" || sub === "retirer") {
      const user = i.options.getUser("membre");
      const n = i.options.getInteger("montant");
      const left = addCoins(user.id, sub === "donner" ? n : -n);
      return reply(i, ok(t(`<@${user.id}> a maintenant ${fmtCoins(left)}.`, `<@${user.id}> now has ${fmtCoins(left)}.`)));
    }
    if (sub === "boutique-ajouter") {
      const role = i.options.getRole("role");
      if (role.managed || role.id === i.guild.roles.everyone?.id) return reply(i, no(t("Ce rôle ne peut pas être vendu.", "This role cannot be sold.")));
      const price = i.options.getInteger("prix");
      const had = eco.shop.find((x) => x.roleId === role.id);
      if (had) had.price = price;
      else if (eco.shop.length >= 25) return reply(i, no(t("25 rôles maximum.", "25 roles maximum.")));
      else eco.shop.push({ roleId: role.id, price });
      save();
      return reply(i, ok(t(`<@&${role.id}> est en vente à ${fmtCoins(price)}.`, `<@&${role.id}> is on sale for ${fmtCoins(price)}.`)));
    }
    if (sub === "boutique-retirer") {
      const k = i.options.getInteger("numero") - 1;
      if (!eco.shop[k]) return reply(i, no(t("Ce numéro n'existe pas.", "This number does not exist.")));
      const [x] = eco.shop.splice(k, 1);
      save();
      return reply(i, ok(t(`<@&${x.roleId}> n'est plus en vente.`, `<@&${x.roleId}> is no longer on sale.`)));
    }
  };

  /* ---------- 2 player games: tic-tac-toe and connect 4 ---------- */
  const duels = new Map(); // game id -> game
  let duelN = 0;
  const duelCheck = (i, opp) => {
    if (!opp || opp.bot || opp.id === i.user.id) return t("Choisis un autre membre (pas toi, pas un bot).", "Pick another member (not you, not a bot).");
    return "";
  };
  const TTT_LINES = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]];
  function tttView(g) {
    const rows = [0, 1, 2].map((r) => new ActionRowBuilder().addComponents([0, 1, 2].map((c) => {
      const k = r * 3 + c;
      const v = g.board[k];
      return new ButtonBuilder().setCustomId(`tl:ttt:${g.id}:${k}`).setLabel(v === 0 ? "❌" : v === 1 ? "⭕" : "·").setStyle(v === 0 ? ButtonStyle.Danger : v === 1 ? ButtonStyle.Primary : ButtonStyle.Secondary).setDisabled(v !== null || Boolean(g.over));
    })));
    const status = g.over || t(`Au tour de <@${g.players[g.turn]}> (${g.turn ? "⭕" : "❌"})`, `<@${g.players[g.turn]}>'s turn (${g.turn ? "⭕" : "❌"})`);
    return { content: `🎮 **${t("Morpion", "Tic-tac-toe")}** · ❌ <@${g.players[0]}> vs ⭕ <@${g.players[1]}>\n${status}`, components: rows, allowedMentions: { users: g.over ? [] : [g.players[g.turn]] } };
  }
  H.morpion = async (i) => {
    const opp = i.options.getUser("adversaire");
    const bad = duelCheck(i, opp);
    if (bad) return reply(i, no(bad));
    const g = { id: String(++duelN), kind: "ttt", players: [i.user.id, opp.id], turn: 0, board: Array(9).fill(null), over: "" };
    duels.set(g.id, g);
    return i.reply(tttView(g));
  };
  async function tttPlay(i, id, cell) {
    const g = duels.get(id);
    if (!g || g.over) return reply(i, no(t("Cette partie est terminée.", "This game is over.")));
    if (!g.players.includes(i.user.id)) return reply(i, no(t("Tu ne joues pas dans cette partie.", "You are not playing in this game.")));
    if (g.players[g.turn] !== i.user.id) return reply(i, no(t("Ce n'est pas ton tour.", "It is not your turn.")));
    const k = Number(cell);
    if (!(k >= 0 && k < 9) || g.board[k] !== null) return reply(i, no(t("Case déjà prise.", "Square already taken.")));
    g.board[k] = g.turn;
    if (TTT_LINES.some((l) => l.every((x) => g.board[x] === g.turn))) g.over = t(`🏆 <@${i.user.id}> gagne !`, `🏆 <@${i.user.id}> wins!`);
    else if (g.board.every((x) => x !== null)) g.over = t("🤝 Match nul !", "🤝 Draw!");
    else g.turn = 1 - g.turn;
    if (g.over) duels.delete(g.id);
    return i.update(tttView(g));
  }
  const C4_W = 7;
  const C4_H = 6;
  function c4View(g) {
    const grid = [];
    for (let r = 0; r < C4_H; r++) grid.push(Array.from({ length: C4_W }, (_, c) => (g.board[c][C4_H - 1 - r] === 0 ? "🔴" : g.board[c][C4_H - 1 - r] === 1 ? "🟡" : "⚫")).join(""));
    const btn = (c) => new ButtonBuilder().setCustomId(`tl:c4:${g.id}:${c}`).setLabel(String(c + 1)).setStyle(ButtonStyle.Secondary).setDisabled(Boolean(g.over) || g.board[c].length >= C4_H);
    const status = g.over || t(`Au tour de <@${g.players[g.turn]}> (${g.turn ? "🟡" : "🔴"})`, `<@${g.players[g.turn]}>'s turn (${g.turn ? "🟡" : "🔴"})`);
    return {
      content: `🎮 **${t("Puissance 4", "Connect 4")}** · 🔴 <@${g.players[0]}> vs 🟡 <@${g.players[1]}>\n${grid.join("\n")}\n${"1️⃣2️⃣3️⃣4️⃣5️⃣6️⃣7️⃣"}\n${status}`,
      components: [new ActionRowBuilder().addComponents([0, 1, 2, 3].map(btn)), new ActionRowBuilder().addComponents([4, 5, 6].map(btn))],
      allowedMentions: { users: g.over ? [] : [g.players[g.turn]] },
    };
  }
  const c4Won = (b, c, p) => {
    const r = b[c].length - 1;
    const at = (cc, rr) => (cc >= 0 && cc < C4_W && rr >= 0 && rr < C4_H ? b[cc][rr] : undefined);
    for (const [dc, dr] of [[1, 0], [0, 1], [1, 1], [1, -1]]) {
      let n = 1;
      for (const s of [1, -1]) for (let k = 1; k < 4 && at(c + dc * k * s, r + dr * k * s) === p; k++) n++;
      if (n >= 4) return true;
    }
    return false;
  };
  H.puissance4 = async (i) => {
    const opp = i.options.getUser("adversaire");
    const bad = duelCheck(i, opp);
    if (bad) return reply(i, no(bad));
    const g = { id: String(++duelN), kind: "c4", players: [i.user.id, opp.id], turn: 0, board: Array.from({ length: C4_W }, () => []), over: "" };
    duels.set(g.id, g);
    return i.reply(c4View(g));
  };
  async function c4Play(i, id, col) {
    const g = duels.get(id);
    if (!g || g.over) return reply(i, no(t("Cette partie est terminée.", "This game is over.")));
    if (!g.players.includes(i.user.id)) return reply(i, no(t("Tu ne joues pas dans cette partie.", "You are not playing in this game.")));
    if (g.players[g.turn] !== i.user.id) return reply(i, no(t("Ce n'est pas ton tour.", "It is not your turn.")));
    const c = Number(col);
    if (!(c >= 0 && c < C4_W) || g.board[c].length >= C4_H) return reply(i, no(t("Colonne pleine.", "Column full.")));
    g.board[c].push(g.turn);
    if (c4Won(g.board, c, g.turn)) g.over = t(`🏆 <@${i.user.id}> gagne !`, `🏆 <@${i.user.id}> wins!`);
    else if (g.board.every((x) => x.length >= C4_H)) g.over = t("🤝 Match nul !", "🤝 Draw!");
    else g.turn = 1 - g.turn;
    if (g.over) duels.delete(g.id);
    return i.update(c4View(g));
  }

  /* ---------- counting channel ---------- */
  async function onCounting(message) {
    const c = db.cfg.counting;
    if (!c.channelId || message.channelId !== c.channelId || message.author?.bot) return false;
    const m = /^\s*(\d{1,9})\b/.exec(String(message.content || ""));
    if (!m) return false; // not a number: just chat
    const n = Number(m[1]);
    if (n === c.n + 1 && message.author.id !== c.last) {
      c.n = n;
      c.last = message.author.id;
      if (n > (c.best || 0)) c.best = n;
      save();
      await Promise.resolve(message.react?.(n % 100 === 0 ? "🎉" : "✅")).catch(() => {});
      return true;
    }
    const was = c.n;
    const why = message.author.id === c.last && n === c.n + 1 ? t("on ne compte pas deux fois de suite", "no counting twice in a row") : t(`le bon nombre était **${c.n + 1}**`, `the right number was **${c.n + 1}**`);
    c.n = 0;
    c.last = "";
    save();
    await Promise.resolve(message.react?.("❌")).catch(() => {});
    await Promise.resolve(message.channel.send?.({ content: t(`💥 <@${message.author.id}> a cassé la série à **${was}** (${why}). On recommence à **1** ! Record : **${c.best}**`, `💥 <@${message.author.id}> broke the streak at **${was}** (${why}). Back to **1**! Record: **${c.best}**`), allowedMentions: { users: [message.author.id] } })).catch(() => {});
    return true;
  }
  H.comptage = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    const c = db.cfg.counting;
    const id = i.options.getChannel?.("salon")?.id || i.channelId;
    if (c.channelId === id) {
      c.channelId = "";
      save();
      return reply(i, ok(t(`<#${id}> n'est plus un salon de comptage.`, `<#${id}> is no longer a counting channel.`)));
    }
    Object.assign(c, { channelId: id, n: 0, last: "" });
    save();
    return reply(i, ok(t(`<#${id}> est le salon de comptage : commencez à **1** ! Pas deux fois de suite la même personne.`, `<#${id}> is the counting channel: start at **1**! Not twice in a row by the same person.`)));
  };

  /* ---------- counters (voice channels showing numbers) ---------- */
  const counterValues = (guild) => ({
    members: t(`👥 Membres : ${guild.memberCount ?? 0}`, `👥 Members: ${guild.memberCount ?? 0}`),
    trades: t(`🤝 Trades : ${(db.crossStats.done || 0) + (db.indexStats.done || 0)}`, `🤝 Trades: ${(db.crossStats.done || 0) + (db.indexStats.done || 0)}`),
    vouches: t(`⭐ Vouches : ${Object.values(db.vouches).reduce((a, l) => a + l.length, 0)}`, `⭐ Vouches: ${Object.values(db.vouches).reduce((a, l) => a + l.length, 0)}`),
  });
  let countersAt = 0;
  async function tickCounters(force = false) {
    const c = db.cfg.counters;
    if (!c.categoryId || (!force && Date.now() - countersAt < 10 * 60_000)) return 0; // Discord: 2 renames every 10 minutes
    countersAt = Date.now();
    let changed = 0;
    for (const guild of client?.guilds?.cache?.values?.() || []) {
      const values = counterValues(guild);
      for (const key of ["members", "trades", "vouches"]) {
        const ch = c[key] ? guild.channels.cache?.get?.(c[key]) : null;
        if (ch && ch.name !== values[key]) if (await Promise.resolve(ch.setName(values[key])).then(() => true).catch(() => false)) changed++;
      }
    }
    return changed;
  }
  H.compteurs = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    const c = db.cfg.counters;
    const guild = i.guild;
    if (i.options.getSubcommand() === "supprimer") {
      if (!c.categoryId) return reply(i, no(t("Il n'y a pas de compteurs.", "There are no counters.")));
      for (const id of [c.members, c.trades, c.vouches, c.categoryId]) {
        const ch = await Promise.resolve(guild.channels.fetch(id)).catch(() => null);
        await Promise.resolve(ch?.delete?.("counters removed")).catch(() => {});
      }
      db.cfg.counters = { categoryId: "", members: "", trades: "", vouches: "" };
      save();
      return reply(i, ok(t("Compteurs supprimés.", "Counters deleted.")));
    }
    if (c.categoryId && guild.channels.cache?.get?.(c.categoryId)) return reply(i, no(t("Les compteurs existent déjà. `/compteurs supprimer` d'abord.", "The counters already exist. `/compteurs supprimer` first.")));
    await i.deferReply({ flags: ephemeral });
    const locked = [{ id: guild.roles.everyone.id, deny: [P.Connect] }];
    try {
      const cat = await guild.channels.create({ name: t("📊 STATISTIQUES", "📊 STATISTICS"), type: ChannelType.GuildCategory, position: 0, permissionOverwrites: locked, reason: "counters" });
      const values = counterValues(guild);
      const made = {};
      for (const key of ["members", "trades", "vouches"]) made[key] = (await guild.channels.create({ name: values[key], type: ChannelType.GuildVoice, parent: cat.id, permissionOverwrites: locked, reason: "counters" })).id;
      db.cfg.counters = { categoryId: cat.id, ...made };
      await Promise.resolve(cat.setPosition?.(0)).catch(() => {});
    } catch (error) {
      console.error("⚠️ Counters:", error?.message || error);
      save();
      return i.editReply(no(t("Je n'ai pas pu créer les compteurs (il me faut « Gérer les salons »).", "I could not create the counters (I need Manage Channels).")));
    }
    save();
    return i.editReply(ok(t("Compteurs créés en haut du serveur : membres, trades, vouches. Ils se mettent à jour toutes les 10 minutes (limite de Discord).", "Counters created at the top of the server: members, trades, vouches. They update every 10 minutes (Discord limit).")));
  };

  /* ---------- invite tracker ---------- */
  const inviteUses = new Map(); // guild id -> Map(code -> uses)
  async function cacheInvites(guild) {
    const list = await Promise.resolve(guild.invites?.fetch?.()).catch(() => null);
    if (!list) return false;
    inviteUses.set(guild.id, new Map([...list.values()].map((v) => [v.code, { uses: v.uses || 0, max: v.maxUses || 0, inviter: v.inviter?.id || v.inviterId || "" }])));
    return true;
  }
  /* who invited whom: an announcement in the invites channel on every join and leave */
  const invReal = (s) => Math.max(0, (s?.joins || 0) - (s?.left || 0) - (s?.fake || 0) + (s?.bonus || 0));
  const INV_JOIN = () => t("📥 {user} vient d'arriver, invité par **{inviter}** qui a maintenant **{invites}** invitation(s) !", "📥 {user} joined, invited by **{inviter}** who now has **{invites}** invite(s)!");
  const INV_LEAVE = () => t("📤 **{name}** est parti. Il avait été invité par **{inviter}** ({invites} invitation(s)).", "📤 **{name}** left. Invited by **{inviter}** ({invites} invite(s)).");
  function invFill(text, member, inviterId, how) {
    const s = db.invites[inviterId];
    const ageDays = Math.floor((Date.now() - (member.user?.createdTimestamp || Date.now())) / 86_400_000);
    return String(text || "")
      .replaceAll("{user}", `${member}`)
      .replaceAll("{name}", member.user?.username || member.displayName || "?")
      .replaceAll("{inviter}", inviterId ? `<@${inviterId}>` : how)
      .replaceAll("{invites}", String(inviterId ? invReal(s) : 0))
      .replaceAll("{count}", String(member.guild?.memberCount || ""))
      .replaceAll("{age}", ageDays >= 365 ? t(`${Math.floor(ageDays / 365)} an(s)`, `${Math.floor(ageDays / 365)} year(s)`) : t(`${ageDays} jour(s)`, `${ageDays} day(s)`))
      .replaceAll("{server}", member.guild?.name || "");
  }
  async function invAnnounce(member, inviterId, how, leaving) {
    const cfg = db.cfg.invites;
    if (!cfg.channelId) return;
    const channel = await Promise.resolve(member.guild.channels.fetch(cfg.channelId)).catch(() => null);
    if (!channel?.send) return;
    const s = db.invites[inviterId] || {};
    const fresh = Boolean(member.user?.createdTimestamp) && Date.now() - member.user.createdTimestamp < (cfg.fakeDays || 0) * 86_400_000;
    const e = embed(leaving ? 0xed4245 : 0x57f287)
      .setAuthor({ name: member.user?.username || "?", iconURL: member.user?.displayAvatarURL?.() || undefined })
      .setDescription(invFill(leaving ? cfg.leave || INV_LEAVE() : cfg.message || INV_JOIN(), member, inviterId, how))
      .setThumbnail(member.user?.displayAvatarURL?.() || null);
    if (!leaving) e.addFields({ name: t("👤 Membre n°", "👤 Member #"), value: `**${member.guild.memberCount || "?"}**`, inline: true }, { name: t("📅 Compte créé", "📅 Account made"), value: member.user?.createdTimestamp ? `<t:${Math.floor(member.user.createdTimestamp / 1000)}:R>${fresh ? " ⚠️" : ""}` : "?", inline: true });
    if (inviterId) e.addFields({ name: t("📨 Invitations de l'inviteur", "📨 Inviter's invites"), value: t(`✅ ${invReal(s)} valides · 📥 ${s.joins || 0} · 📤 ${s.left || 0} partis${s.fake ? ` · ⚠️ ${s.fake} faux` : ""}${s.bonus ? ` · 🎁 ${s.bonus} bonus` : ""}`, `✅ ${invReal(s)} valid · 📥 ${s.joins || 0} · 📤 ${s.left || 0} left`), inline: false });
    if (fresh && !leaving) e.setFooter({ text: t(`⚠️ Compte de moins de ${cfg.fakeDays} jours : compté comme faux`, `⚠️ Account younger than ${cfg.fakeDays} days: counted as fake`) });
    await channel.send({ embeds: [e], allowedMentions: { parse: [] } }).catch(() => {});
  }
  async function trackJoin(member) {
    const guild = member.guild;
    const old = inviteUses.get(guild.id) || new Map();
    const list = await Promise.resolve(guild.invites?.fetch?.()).catch(() => null);
    let inviter = "", how = t("un lien inconnu", "an unknown link");
    if (list) {
      const now = new Map([...list.values()].map((v) => [v.code, { uses: v.uses || 0, max: v.maxUses || 0, inviter: v.inviter?.id || v.inviterId || "" }]));
      inviteUses.set(guild.id, now);
      for (const [code, v] of now) if (v.uses > (old.get(code)?.uses || 0)) inviter = v.inviter;
      // the link was used up and deleted (one use): the one that is gone
      if (!inviter) for (const [code, v] of old) if (!now.has(code) && v.inviter && v.max && v.uses + 1 >= v.max) inviter = v.inviter;
    }
    if (!inviter && guild.vanityURLCode) how = t(`le lien du serveur (discord.gg/${guild.vanityURLCode})`, `the server link (discord.gg/${guild.vanityURLCode})`);
    if (inviter === member.id) inviter = "";
    if (inviter) {
      db.invitedBy[member.id] = inviter;
      const st = (db.invites[inviter] ||= { joins: 0, left: 0 });
      st.joins++;
      if (member.user?.createdTimestamp && Date.now() - member.user.createdTimestamp < (db.cfg.invites.fakeDays || 0) * 86_400_000) {
        st.fake = (st.fake || 0) + 1;
        db.fakeInvite = { ...(db.fakeInvite || {}), [member.id]: true };
      }
      save();
    }
    await invAnnounce(member, inviter, how, false);
    return inviter;
  }
  async function trackLeave(member) {
    const inviter = db.invitedBy[member.id];
    if (inviter) {
      const s = (db.invites[inviter] ||= { joins: 0, left: 0 });
      if (db.fakeInvite?.[member.id]) {
        s.fake = Math.max(0, (s.fake || 0) - 1); // a fake one that leaves is counted once (as gone)
        delete db.fakeInvite[member.id];
      }
      s.left++;
      delete db.invitedBy[member.id];
      save();
    }
    await invAnnounce(member, inviter || "", t("un lien inconnu", "an unknown link"), true);
  }
  H.invites = async (i) => {
    const sub = i.options.getSubcommand(false) || "voir";
    const cfg = db.cfg.invites;
    if (["salon", "message", "bonus", "reset"].includes(sub) && need_perm(i, P.ManageGuild)) return;
    if (sub === "salon") {
      const channel = i.options.getBoolean("couper") ? null : i.options.getChannel("salon") || i.channel;
      cfg.channelId = channel ? channel.id : "";
      const days = i.options.getInteger("faux_jours");
      if (days !== null) cfg.fakeDays = days;
      save(true);
      return reply(i, ok(channel ? t(`Chaque arrivée et départ sera annoncé dans ${channel}, avec qui a invité la personne. Les comptes de moins de **${cfg.fakeDays} jours** comptent comme faux.`, `Joins and leaves will be announced in ${channel}.`) : t("Annonces des invitations coupées.", "Invite announcements off.")));
    }
    if (sub === "message") {
      for (const [opt, key] of [["arrivee", "message"], ["depart", "leave"]]) {
        const v = i.options.getString(opt);
        if (v !== null) cfg[key] = ["-", "défaut", "defaut"].includes(v.trim().toLowerCase()) ? "" : v.replace(/\\n/g, "\n").slice(0, 1500);
      }
      save(true);
      return reply(i, ok(t(`Messages enregistrés.\n**Arrivée :** ${cfg.message || INV_JOIN()}\n**Départ :** ${cfg.leave || INV_LEAVE()}\n-# Variables : {user} {name} {inviter} {invites} {count} {age} {server}`, "Messages saved.")));
    }
    if (sub === "bonus") {
      const user = i.options.getUser("membre");
      const n = i.options.getInteger("nombre");
      const st = (db.invites[user.id] ||= { joins: 0, left: 0 });
      st.bonus = (st.bonus || 0) + n;
      save(true);
      return reply(i, ok(t(`${n >= 0 ? "+" : ""}${n} invitation(s) pour <@${user.id}> : il en a maintenant **${invReal(st)}**.`, `${user} now has ${invReal(st)} invite(s).`)));
    }
    if (sub === "reset") {
      const user = i.options.getUser("membre");
      if (user) delete db.invites[user.id];
      else db.invites = {};
      save(true);
      return reply(i, ok(user ? t(`Invitations de <@${user.id}> remises à zéro.`, "Reset.") : t("Toutes les invitations sont remises à zéro.", "Every invite reset.")));
    }
    if (sub === "voir") {
      const user = i.options.getUser("membre") || i.user;
      const st = db.invites[user.id] || { joins: 0, left: 0 };
      const invited = Object.entries(db.invitedBy).filter(([, by]) => by === user.id).slice(-10).map(([id]) => `<@${id}>`);
      const rank = Object.entries(db.invites).map(([id, x]) => [id, invReal(x)]).filter((r) => r[1] > 0).sort((a, b) => b[1] - a[1]).findIndex(([id]) => id === user.id) + 1;
      return i.reply({ embeds: [embed(0x5865f2).setAuthor({ name: user.username, iconURL: user.displayAvatarURL?.() || undefined }).setTitle(t("📨  Invitations", "📨  Invites")).setDescription(t(`**${invReal(st)}** invitation(s) valide(s)${rank ? ` · **#${rank}** du classement` : ""}`, `**${invReal(st)}** valid invite(s)`)).addFields({ name: t("📥 Arrivés", "📥 Joined"), value: String(st.joins || 0), inline: true }, { name: t("📤 Partis", "📤 Left"), value: String(st.left || 0), inline: true }, { name: t("⚠️ Faux", "⚠️ Fake"), value: String(st.fake || 0), inline: true }, { name: "🎁 Bonus", value: String(st.bonus || 0), inline: true }, { name: t("👥 Derniers invités encore là", "👥 Last invited still here"), value: invited.join(" ") || "—" })], allowedMentions: { parse: [] } });
    }
    const rows = Object.entries(db.invites).map(([id, st]) => [id, invReal(st), st]).filter((r) => r[1] > 0).sort((a, b) => b[1] - a[1]).slice(0, 10);
    const medal = ["🥇", "🥈", "🥉"];
    return i.reply({ embeds: [embed(0x5865f2).setTitle(t("📨  Meilleurs inviteurs", "📨  Top inviters")).setDescription(rows.length ? rows.map(([id, n, st], k) => `${medal[k] || `**${k + 1}.**`} <@${id}> · **${n}** ${t("invitation(s)", "invite(s)")} · -# 📤 ${st.left || 0}${st.fake ? ` · ⚠️ ${st.fake}` : ""}`).join("\n") : t("*Personne pour le moment.*", "*Nobody yet.*"))], allowedMentions: { parse: [] } });
  };

  /* ---------- channels for / commands only ---------- */
  async function onCommandsOnly(message) {
    if (!message.guild || message.author?.bot || !db.cfg.commandsOnly.channels.includes(message.channelId)) return false;
    if (message.member?.permissions?.has?.(P.ManageMessages)) return false;
    await Promise.resolve(message.delete?.()).catch(() => {});
    const hint = await Promise.resolve(message.channel.send?.({ content: t(`-# <@${message.author.id}> ici tu peux seulement utiliser les commandes **/**`, `-# <@${message.author.id}> here you can only use **/** commands`), allowedMentions: { users: [message.author.id] }, flags: MessageFlags.SuppressNotifications })).catch(() => null);
    if (hint?.delete) setTimeout(() => hint.delete().catch(() => {}), 6000).unref?.();
    return true;
  }
  H.commandsonly = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    const id = i.options.getChannel?.("salon")?.id || i.channelId;
    const added = toggle(db.cfg.commandsOnly.channels, id);
    save();
    return reply(i, ok(added ? t(`<#${id}> : seulement les commandes **/**. Les messages normaux sont supprimés (sauf le staff).`, `<#${id}>: only **/** commands. Normal messages are deleted (except staff).`) : t(`<#${id}> redevient un salon normal.`, `<#${id}> is a normal channel again.`)));
  };

  /* ---------- bad words ---------- */
  /* lower case, no accents, letters written with numbers or symbols, repeated letters ("conaaaard") */
  const plain = (x) =>
    String(x || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[0@4]/g, (c) => ({ 0: "o", "@": "a", 4: "a" })[c])
      .replace(/[1!|]/g, "i")
      .replace(/3/g, "e")
      .replace(/\$|5/g, "s")
      .replace(/(.)\1{2,}/g, "$1");
  /* The bad word found in a message, or "". Short words must stand alone ("pd" not in "pdf"); long ones are found anywhere. */
  function badWordIn(content) {
    const text = plain(content);
    const squeezed = text.replace(/[^a-z]/g, "");
    for (const w of db.cfg.badwords.words) {
      const p = plain(w);
      if (!p) continue;
      if (p.includes(" ")) {
        if (text.replace(/\s+/g, " ").includes(p)) return w;
      } else if (p.length <= 4) {
        if (new RegExp(`(^|[^a-z])${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z]|$)`).test(text)) return w;
      } else if (squeezed.includes(p)) return w;
    }
    return "";
  }
  H.antibadwords = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    const b = db.cfg.badwords;
    const sub = i.options.getSubcommand();
    let note = "";
    if (sub === "actif") b.on = i.options.getBoolean("actif");
    if (sub === "ajouter" || sub === "retirer") {
      const word = String(i.options.getString("mot") || "").trim().toLowerCase();
      if (!word) return reply(i, no(t("Écris un mot.", "Write a word.")));
      const k = b.words.findIndex((w) => plain(w) === plain(word));
      if (sub === "ajouter") {
        if (k >= 0) return reply(i, no(t("Ce mot est déjà dans la liste.", "This word is already on the list.")));
        if (b.words.length >= 300) return reply(i, no(t("300 mots maximum.", "300 words maximum.")));
        b.words.push(word);
        note = t(`« ${word} » ajouté.`, `"${word}" added.`);
      } else {
        if (k < 0) return reply(i, no(t("Ce mot n'est pas dans la liste.", "This word is not on the list.")));
        b.words.splice(k, 1);
        note = t(`« ${word} » retiré.`, `"${word}" removed.`);
      }
    }
    if (sub === "sanction") setSanction(i, b);
    if (sub === "salon") {
      const id = i.options.getChannel?.("salon")?.id || i.channelId;
      note = toggle(b.channels, id) ? t(`<#${id}> est ignoré.`, `<#${id}> is ignored.`) : t(`<#${id}> n'est plus ignoré.`, `<#${id}> is no longer ignored.`);
    }
    if (sub === "role") {
      const id = i.options.getRole("role").id;
      note = toggle(b.roles, id) ? t(`<@&${id}> est ignoré.`, `<@&${id}> is ignored.`) : t(`<@&${id}> n'est plus ignoré.`, `<@&${id}> is no longer ignored.`);
    }
    if (sub === "reset") db.cfg.badwords = { ...defaults().cfg.badwords, on: b.on };
    save();
    const c = db.cfg.badwords;
    const e = embed(0xe74c3c)
      .setTitle(t("🤬  Filtre des gros mots", "🤬  Bad words filter"))
      .addFields(
        { name: t("État", "State"), value: c.on ? "✅" : "❌", inline: true },
        { name: t("Sanction", "Sanction"), value: sanctionText(c), inline: true },
        { name: t(`Mots (${c.words.length})`, `Words (${c.words.length})`), value: `||${c.words.join(", ")}||`.slice(0, 1024) },
        { name: t("Salons ignorés", "Ignored channels"), value: listOf(c.channels, "#") },
        { name: t("Rôles ignorés", "Ignored roles"), value: listOf(c.roles, "@&") }
      )
      .setFooter({ text: t("Le staff (Gérer les messages) n'est jamais touché.", "Staff (Manage Messages) is never affected.") });
    return i.reply({ content: sub === "liste" ? undefined : ok(note || t("Filtre mis à jour.", "Filter updated.")), embeds: [e], flags: ephemeral, allowedMentions: { parse: [] } });
  };

  /* ---------- the work of the middlemen and indexers ---------- */
  const addStat = (id, key) => {
    if (!id) return;
    const s = (db.staffStats[id] ||= { ct: 0, ix: 0 });
    s[key] = (s[key] || 0) + 1;
    save();
  };
  H.mmstats = async (i) => {
    const user = i.options.getUser("membre");
    const vouchCount = (id) => (db.vouches[id] || []).length;
    if (user) {
      const s = db.staffStats[user.id] || { ct: 0, ix: 0 };
      const { avg } = vouchStats(user.id);
      const e = embed(0x19c7a0)
        .setTitle(t(`🛡️  Stats de ${user.username}`, `🛡️  ${user.username}'s stats`))
        .setThumbnail(user.displayAvatarURL?.() || null)
        .addFields({ name: t("🔁 Cross-trades", "🔁 Cross-trades"), value: `**${s.ct || 0}**`, inline: true }, { name: t("📖 Index", "📖 Indexes"), value: `**${s.ix || 0}**`, inline: true }, { name: t("⭐ Vouches", "⭐ Vouches"), value: `**${vouchCount(user.id)}**${vouchCount(user.id) ? ` · ${avg.toFixed(1)}/5` : ""}`, inline: true });
      return i.reply({ embeds: [e], allowedMentions: { parse: [] } });
    }
    const rows = Object.entries(db.staffStats).map(([id, s]) => ({ id, total: (s.ct || 0) + (s.ix || 0), ...s })).filter((r) => r.total).sort((a, b) => b.total - a.total).slice(0, 10);
    const medal = ["🥇", "🥈", "🥉"];
    const e = embed(0x19c7a0)
      .setTitle(t("🛡️  Classement des middlemen", "🛡️  Middlemen ranking"))
      .setDescription(rows.length ? rows.map((r, k) => `${medal[k] || `**${k + 1}.**`} <@${r.id}> · **${r.total}** (🔁 ${r.ct || 0} · 📖 ${r.ix || 0} · ⭐ ${vouchCount(r.id)})`).join("\n") : t("*Aucun trade ou index terminé pour le moment.*", "*No trade or index done yet.*"));
    return i.reply({ embeds: [e], allowedMentions: { parse: [] } });
  };

  /* ---------- the XP leaderboard that updates by itself ---------- */
  const xpBoardSig = (guild) => JSON.stringify(Object.entries(db.xp).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([id, xp]) => [id, xp, guild?.members?.cache?.get?.(id)?.displayName || ""]));
  let boardShown = "";
  let boardBusy = false;
  let boardDrawn = 0;
  const BOARD_EVERY = 5 * 60_000; // drawing the picture is heavy for a small host: at most once every 5 minutes
  async function xpBoardBody(guild) {
    const top = Object.entries(db.xp).sort((a, b) => b[1] - a[1]).slice(0, 10);
    const rows = await Promise.all(
      top.map(async ([id, xp]) => {
        const m = await Promise.resolve(guild?.members?.fetch?.(id)).catch(() => null);
        const l = levelOf(xp);
        return { name: m?.displayName || m?.user?.username || t("Ancien membre", "Former member"), level: l.level, into: l.into, need: l.need, xp, avatar: m ? await loadAvatar(m, 64).catch(() => null) : null };
      })
    );
    const file = new AttachmentBuilder(rows.length ? gfx.leaderboard(rows, cardLabel()) : gfx.banner("AZARI", "TOP XP", "#2a1a5e", "#7c4dff"), { name: "xpboard.png" });
    const medal = ["🥇", "🥈", "🥉"];
    const e = embed(0x7c4dff)
      .setTitle(t("🏆  Classement XP", "🏆  XP leaderboard"))
      .setDescription(top.length ? top.map(([id, xp], k) => `${medal[k] || `**${k + 1}.**`} <@${id}> · ${t("niveau", "level")} **${levelOf(xp).level}** · ${xp} XP`).join("\n") : t("*Personne n'a encore d'XP.*", "*Nobody has XP yet.*"))
      .setImage("attachment://xpboard.png");
    return { embeds: [e], files: [file], allowedMentions: { parse: [] } };
  }
  async function refreshXpBoard(force = false) {
    const cfg = db.cfg.levels;
    if (!cfg.boardChannelId || !cfg.boardMsgId || boardBusy) return false;
    boardBusy = true;
    try {
      const channel = await Promise.resolve(client?.channels?.fetch?.(cfg.boardChannelId)).catch(() => null);
      const sig = xpBoardSig(channel?.guild);
      if (!force && sig === boardShown) return false;
      const message = channel ? await Promise.resolve(channel.messages?.fetch?.(cfg.boardMsgId)).catch(() => null) : null;
      if (!message) {
        cfg.boardMsgId = "";
        save();
        return false;
      }
      if (!force && Date.now() - boardDrawn < BOARD_EVERY) return false;
      await message.edit({ ...(await xpBoardBody(channel.guild)), attachments: [] });
      boardShown = sig;
      boardDrawn = Date.now();
      return true;
    } finally {
      boardBusy = false;
    }
  }

  /* ---------- ticket transcripts: the whole conversation is saved in the logs before a ticket is deleted ---------- */
  const esc = (x) => String(x ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  async function fetchAll(channel, max = 1000) {
    const all = [];
    let before;
    while (all.length < max) {
      const batch = await Promise.resolve(channel.messages?.fetch?.({ limit: 100, ...(before ? { before } : {}) })).catch(() => null);
      const list = [...(batch?.values?.() || [])];
      if (!list.length) break;
      all.push(...list);
      before = list[list.length - 1].id;
      if (list.length < 100) break;
    }
    return all.sort((a, b) => (a.createdTimestamp || 0) - (b.createdTimestamp || 0));
  }
  function transcriptHtml(channel, messages, closedBy) {
    const rows = messages.map((m) => {
      const who = m.member?.displayName || m.author?.username || "?";
      const when = new Date(m.createdTimestamp || 0).toLocaleString("fr-FR", { timeZone: "Europe/Paris" });
      const embeds = (m.embeds || []).map((e) => {
        const j = e.toJSON ? e.toJSON() : e.data || e;
        const fields = (j.fields || []).map((f) => `<div class="f"><b>${esc(f.name)}</b><br>${esc(f.value)}</div>`).join("");
        return `<div class="e">${j.title ? `<b>${esc(j.title)}</b><br>` : ""}${esc(j.description || "")}${fields}</div>`;
      }).join("");
      const files = [...(m.attachments?.values?.() || [])].map((a) => `<a href="${esc(a.url)}">📎 ${esc(a.name || "fichier")}</a>`).join(" ");
      return `<div class="m"><img src="${esc(m.author?.displayAvatarURL?.() || "")}" alt=""><div><span class="n">${esc(who)}</span>${m.author?.bot ? '<span class="b">BOT</span>' : ""}<span class="t">${esc(when)}</span><div class="c">${esc(m.content || "").replace(/\n/g, "<br>")}</div>${embeds}${files ? `<div>${files}</div>` : ""}</div></div>`;
    });
    return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(channel.name)}</title><style>body{background:#1e1f22;color:#dbdee1;font-family:system-ui,sans-serif;margin:0;padding:16px}h1{font-size:18px}.m{display:flex;gap:12px;padding:8px 0;border-bottom:1px solid #2b2d31}.m img{width:40px;height:40px;border-radius:50%;background:#2b2d31}.n{font-weight:600;color:#fff;margin-right:6px}.b{background:#5865f2;color:#fff;font-size:10px;padding:1px 4px;border-radius:3px;margin-right:6px}.t{color:#949ba4;font-size:12px}.c{margin-top:2px;white-space:pre-wrap;word-break:break-word}.e{border-left:4px solid #5865f2;background:#2b2d31;padding:8px;margin-top:4px;border-radius:4px}.f{margin-top:4px}a{color:#00a8fc}</style></head><body><h1>#${esc(channel.name)}</h1><p>${esc(channel.topic || "")} · ${messages.length} messages · fermé par ${esc(closedBy?.username || closedBy?.id || "?")}</p>${rows.join("")}</body></html>`;
  }
  /* Saves the ticket in the logs channel. Returns true when it was sent. */
  async function saveTranscript(channel, closedBy) {
    const id = db.cfg.logs.channelId;
    if (!ON || !id || !channel) return false;
    const logs = await Promise.resolve((channel.guild?.channels || client?.channels)?.fetch?.(id)).catch(() => null);
    if (!logs?.send) return false;
    const messages = await fetchAll(channel);
    const people = [...new Set(messages.filter((m) => !m.author?.bot).map((m) => m.author?.id).filter(Boolean))];
    const file = new AttachmentBuilder(Buffer.from(transcriptHtml(channel, messages, closedBy), "utf8"), { name: `transcript-${String(channel.name || channel.id).replace(/[^\w-]/g, "")}.html` });
    const e = embed(0x5865f2)
      .setTitle(`📄  ${t("Transcript", "Transcript")} · #${channel.name || channel.id}`)
      .addFields(
        { name: t("Fermé par", "Closed by"), value: closedBy?.id ? `<@${closedBy.id}>` : t("le bot (inactif)", "the bot (inactive)"), inline: true },
        { name: t("Messages", "Messages"), value: String(messages.length), inline: true },
        { name: t("Participants", "Participants"), value: people.length ? people.map((u) => `<@${u}>`).join(" ").slice(0, 1024) : "—", inline: false }
      )
      .setFooter({ text: t("Ouvre le fichier pour lire toute la conversation.", "Open the file to read the whole conversation.") });
    return Promise.resolve(logs.send({ embeds: [e], files: [file], allowedMentions: { parse: [] } })).then(() => true).catch(() => false);
  }

  /* ---------- scammers blacklist: warns everywhere a scammer shows up in a ticket ---------- */
  const scamWarned = new Set(); // "channel:user" already warned
  const scamEmbed = (id, s) =>
    embed(0xed4245)
      .setTitle(t("🚨  SCAMMER CONNU", "🚨  KNOWN SCAMMER"))
      .setDescription(`<@${id}> (\`${id}\`)\n**${t("Raison", "Reason")} :** ${s.reason}${s.proof ? `\n**${t("Preuve", "Proof")} :** ${s.proof}` : ""}`)
      .setFooter({ text: t(`Ajouté le ${new Date(s.at).toLocaleDateString("fr-FR")}`, `Added on ${new Date(s.at).toLocaleDateString("en-GB")}`) });
  /* A ticket where a blacklisted person is present (owner, partner, added member): one warning per person and ticket. */
  async function scamCheckChannel(channel) {
    if (!ON || !isTicket(channel)) return 0;
    const ids = new Set();
    const owner = String(channel.topic || "").split(":")[1];
    if (owner) ids.add(owner);
    for (const [id, ow] of channel.permissionOverwrites?.cache || []) if (ow?.type === 1 || ow?.type === "member") ids.add(id);
    let warned = 0;
    for (const id of ids) {
      const s = db.scams[id];
      const key = `${channel.id}:${id}`;
      if (!s || scamWarned.has(key)) continue;
      scamWarned.add(key);
      const staff = db.cfg.apps.staffRoleId;
      await Promise.resolve(channel.send({ content: staff ? `<@&${staff}>` : undefined, embeds: [scamEmbed(id, s).setTitle(t("🚨  ATTENTION : SCAMMER DANS CE TICKET", "🚨  WARNING: SCAMMER IN THIS TICKET"))], allowedMentions: { roles: staff ? [staff] : [] } })).catch(() => {});
      warned++;
    }
    return warned;
  }
  async function scamOnJoin(member) {
    const s = db.scams[member.id];
    const id = db.cfg.scam.channelId;
    if (!s || !id) return;
    const ch = await Promise.resolve(member.guild.channels.fetch(id)).catch(() => null);
    await Promise.resolve(ch?.send?.({ content: t(`⚠️ Un scammer connu vient de rejoindre le serveur : <@${member.id}>`, `⚠️ A known scammer just joined the server: <@${member.id}>`), embeds: [scamEmbed(member.id, s)], allowedMentions: { parse: [] } })).catch(() => {});
  }
  H.scam = async (i) => {
    if (need_perm(i, P.ModerateMembers)) return;
    const sub = i.options.getSubcommand();
    if (sub === "salon") {
      if (need_perm(i, P.ManageGuild)) return;
      db.cfg.scam.channelId = i.options.getChannel?.("salon")?.id || i.channelId;
      save();
      return reply(i, ok(t(`Les scammers seront affichés dans <#${db.cfg.scam.channelId}>.`, `Scammers will be shown in <#${db.cfg.scam.channelId}>.`)));
    }
    if (sub === "list") {
      const list = Object.entries(db.scams);
      const e = embed(0xed4245).setTitle(t(`🚨  Blacklist (${list.length})`, `🚨  Blacklist (${list.length})`)).setDescription(list.length ? list.slice(-25).reverse().map(([id, s]) => `<@${id}> · ${s.reason.slice(0, 80)}`).join("\n").slice(0, 4000) : t("Personne.", "Nobody."));
      return i.reply({ embeds: [e], flags: ephemeral, allowedMentions: { parse: [] } });
    }
    const user = i.options.getUser("membre");
    if (sub === "remove") {
      if (!db.scams[user.id]) return reply(i, no(t(`<@${user.id}> n'est pas dans la blacklist.`, `<@${user.id}> is not on the blacklist.`)));
      delete db.scams[user.id];
      save(true);
      return reply(i, ok(t(`<@${user.id}> est retiré de la blacklist.`, `<@${user.id}> is removed from the blacklist.`)));
    }
    if (sub === "add") {
      if (user.id === i.user.id || user.bot) return reply(i, no(t("Impossible.", "Not possible.")));
      const s = { reason: String(i.options.getString("raison") || "").trim(), proof: String(i.options.getString("preuve") || "").trim(), by: i.user.id, at: Date.now() };
      db.scams[user.id] = s;
      save(true);
      const ch = db.cfg.scam.channelId ? await Promise.resolve(i.guild.channels.fetch(db.cfg.scam.channelId)).catch(() => null) : null;
      await Promise.resolve(ch?.send?.({ embeds: [scamEmbed(user.id, s)], allowedMentions: { parse: [] } })).catch(() => {});
      // tickets already open with him are warned now
      for (const c of i.guild.channels.cache?.values?.() || []) await scamCheckChannel(c);
      return reply(i, ok(t(`<@${user.id}> est dans la blacklist.${ch ? ` Affiché dans <#${ch.id}>.` : " (Choisis un salon avec `/scam salon` pour l'afficher.)"}`, `<@${user.id}> is on the blacklist.`)));
    }
  };
  H.scamcheck = async (i) => {
    const user = i.options.getUser("membre");
    const s = db.scams[user.id];
    if (!s) return i.reply({ content: t(`✅ <@${user.id}> n'est **pas** dans la blacklist. Reste quand même prudent et passe par un middleman.`, `✅ <@${user.id}> is **not** on the blacklist. Stay careful anyway and use a middleman.`), flags: ephemeral, allowedMentions: { parse: [] } });
    return i.reply({ embeds: [scamEmbed(user.id, s)], flags: ephemeral, allowedMentions: { parse: [] } });
  };

  /* ---------- inactive tickets: a warning, then the ticket is closed (with its transcript) ---------- */
  const snowflakeTime = (id) => {
    try {
      return Number((BigInt(id) >> 22n) + 1420070400000n);
    } catch {
      return 0;
    }
  };
  /* Closes any ticket of the multitools: transcript, log, clean data, delete. */
  async function closeTicketChannel(channel, by, why = "") {
    await saveTranscript(channel, by).catch(() => false);
    const ct = db.crosstrades[channel.id];
    if (ct) delete db.crosstrades[channel.id];
    delete db.idle[channel.id];
    save(true);
    await log(channel.guild, `🔒 **#${channel.name}**  ·  ${by?.id ? `${t("fermé par", "closed by")} <@${by.id}>` : t("fermé automatiquement (inactif)", "closed automatically (inactive)")}${why ? `  ·  ${why}` : ""}`, 0x747f8d, "ticket");
    await Promise.resolve(channel.delete(why || "ticket closed")).catch((error) => console.error("⚠️ Could not delete the ticket:", error?.message || error));
  }
  /* A ticket that holds something (LTC deal, cross-trade items) is never closed by the bot. */
  const idleCloseable = (channel) => {
    const topic = String(channel?.topic || "");
    if (!isTicket(channel) || topic.startsWith("mm-ticket:")) return false;
    const c = db.crosstrades[channel.id];
    return !(c && (c.recvA || c.recvB) && !["done", "cancelled"].includes(ctPhase(c)));
  };
  async function tickIdleTickets(now = Date.now()) {
    const cfg = db.cfg.tickets;
    if (!cfg.inactiveH) return;
    for (const guild of client?.guilds?.cache?.values?.() || []) {
      for (const channel of guild.channels?.cache?.values?.() || []) {
        if (!idleCloseable(channel)) continue;
        const idle = db.idle[channel.id];
        const lastId = channel.lastMessageId;
        if (idle && lastId && lastId !== idle.msgId) {
          delete db.idle[channel.id]; // someone wrote after the warning: the ticket lives
          save();
          continue;
        }
        if (idle) {
          if (now - idle.warnAt >= cfg.closeH * 3_600_000) await closeTicketChannel(channel, null, "inactive");
          continue;
        }
        const last = lastId ? snowflakeTime(lastId) : channel.createdTimestamp || now;
        if (now - last < cfg.inactiveH * 3_600_000) continue;
        const owner = String(channel.topic || "").split(":")[1];
        const row = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId("tl:keep").setLabel(t("Garder le ticket ouvert", "Keep the ticket open")).setEmoji("✋").setStyle(ButtonStyle.Primary));
        const msg = await Promise.resolve(channel.send({ content: `${owner ? `<@${owner}> ` : ""}${t(`⏰ Ce ticket est inactif depuis **${cfg.inactiveH} h**. Il sera **fermé dans ${cfg.closeH} h** si personne ne répond.`, `⏰ This ticket has been inactive for **${cfg.inactiveH} h**. It will be **closed in ${cfg.closeH} h** if nobody answers.`)}`, components: [row], allowedMentions: { users: owner ? [owner] : [] } })).catch(() => null);
        if (msg) {
          db.idle[channel.id] = { warnAt: now, msgId: msg.id };
          save();
        }
      }
    }
  }
  async function keepTicket(i) {
    delete db.idle[i.channelId];
    save();
    return i.update({ content: t(`✋ <@${i.user.id}> garde le ticket ouvert.`, `✋ <@${i.user.id}> keeps the ticket open.`), components: [], allowedMentions: { parse: [] } });
  }
  H.tickets = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    const cfg = db.cfg.tickets;
    if (i.options.getSubcommand() === "inactif") {
      cfg.inactiveH = i.options.getInteger("heures");
      const close = i.options.getInteger("fermeture");
      if (close) cfg.closeH = close;
      save();
    }
    return reply(i, cfg.inactiveH ? t(`⏰ Un ticket sans message pendant **${cfg.inactiveH} h** reçoit une relance, puis est **fermé ${cfg.closeH} h** après (avec son transcript). Les deals LTC et les cross-trades avec des objets en cours ne sont jamais fermés.`, `⏰ A ticket without a message for **${cfg.inactiveH} h** gets a warning, then is **closed ${cfg.closeH} h** later (with its transcript).`) : t("⏰ Fermeture automatique **désactivée**.", "⏰ Automatic closing **off**."));
  };

  /* ---------- message protection ---------- */
  const spam = new Map(); // user -> [{ at, text, message }]
  const INVITE = /(?:discord\.gg|discord(?:app)?\.com\/invite)\/[\w-]+/i;
  const LINKS = /(?:https?:\/\/|www\.)[^\s<>]+/gi;
  const GIF_HOSTS = ["tenor.com", "giphy.com", "cdn.discordapp.com", "media.discordapp.net"];
  const EMOJI = /<a?:\w+:\d+>|\p{Extended_Pictographic}/gu;
  const hostOf = (url) => cleanDomain(url);
  const hostIn = (host, list) => list.some((d) => host === d || host.endsWith(`.${d}`));
  /* true when the message holds a link that is not allowed */
  function badLink(content, mode, l) {
    const text = String(content || "");
    if (INVITE.test(text)) return true; // an invite is blocked in both modes
    if (mode !== "all") return false;
    return (text.match(LINKS) || []).some((url) => {
      const host = hostOf(url);
      return !(hostIn(host, l.domains) || (l.gifs && hostIn(host, GIF_HOSTS)));
    });
  }
  /* Applies a sanction. Returns the words shown in the notice. */
  async function punish(message, c, reason) {
    const member = message.member;
    if (c.action === "warn") {
      (db.warns[member.id] = db.warns[member.id] || []).push({ by: client?.user?.id || "bot", reason, at: Date.now() });
      save();
      return t(`avertissement (${db.warns[member.id].length} au total)`, `warning (${db.warns[member.id].length} total)`);
    }
    if (c.action === "timeout") {
      await member.timeout(Math.max(1, c.minutes) * 60_000, reason).catch(() => {});
      return t(`sourdine ${c.minutes} min`, `timed out for ${c.minutes} min`);
    }
    if (c.action === "kick") {
      await member.kick(reason).catch(() => {});
      return t("expulsé", "kicked");
    }
    if (c.action === "ban") {
      await message.guild.members.ban(member.id, { reason, deleteMessageSeconds: 3600 }).catch(() => {});
      return t("banni", "banned");
    }
    return "";
  }
  async function notice(message, text) {
    const sent = await Promise.resolve(message.channel.send({ content: text, allowedMentions: { users: [message.author.id] } })).catch(() => null);
    if (sent?.delete) setTimeout(() => sent.delete().catch(() => {}), 6000).unref?.();
  }
  const hasAny = (member, roles) => roles.some((id) => member.roles?.cache?.has?.(id));

  async function protect(message) {
    const s = db.cfg.security;
    if (message.author.bot || !message.guild || !message.member) return false;
    if (message.member.permissions?.has?.(P.ManageMessages)) return false;
    const who = `<@${message.author.id}>`;

    // ---- links
    const l = s.link;
    if (s.antiLink !== "off" && !l.channels.includes(message.channelId) && !hasAny(message.member, l.roles) && badLink(message.content, s.antiLink, l)) {
      await message.delete().catch(() => {});
      const done = await punish(message, l, "anti-link");
      const base = l.text ? l.text.replaceAll("{user}", who) : t(`🔗 ${who}, les liens ne sont pas autorisés ici.`, `🔗 ${who}, links are not allowed here.`);
      await notice(message, done ? `${base} (${done})` : base);
      await log(message.guild, `🔗 **Anti-link** ${message.author} <#${message.channelId}>\n${String(message.content).slice(0, 300)}`, 0xe67e22);
      return true;
    }

    // ---- bad words
    const bw = db.cfg.badwords;
    if (bw.on && !bw.channels.includes(message.channelId) && !hasAny(message.member, bw.roles)) {
      const word = badWordIn(message.content);
      if (word) {
        await message.delete().catch(() => {});
        const done = await punish(message, bw, "bad word");
        await notice(message, t(`🤬 ${who}, surveille ton langage.${done ? ` (${done})` : ""}`, `🤬 ${who}, watch your language.${done ? ` (${done})` : ""}`));
        return true;
      }
    }

    // ---- spam
    const p = s.spam;
    if (!s.antiSpam || p.channels.includes(message.channelId) || hasAny(message.member, p.roles)) return false;
    const content = String(message.content || "");
    const now = Date.now();
    const window = Math.max(p.seconds, 30) * 1000;
    const history = (spam.get(message.author.id) || []).filter((x) => now - x.at < window);
    history.push({ at: now, text: content.trim().toLowerCase(), message });
    spam.set(message.author.id, history);

    let why = "";
    const recent = history.filter((x) => now - x.at < p.seconds * 1000);
    if (recent.length >= p.messages) why = t("spam", "spam");
    const mentions = (message.mentions?.users?.size || 0) + (message.mentions?.roles?.size || 0) || (content.match(/<@[!&]?\d+>/g) || []).length;
    if (!why && p.mentions && mentions > p.mentions) why = t("trop de mentions", "too many mentions");
    const same = history.filter((x) => now - x.at < 30_000 && x.text && x.text === content.trim().toLowerCase());
    if (!why && p.duplicates && same.length > p.duplicates) why = t("messages répétés", "repeated messages");
    const letters = content.replace(/[^\p{L}]/gu, "");
    if (!why && p.caps && letters.length >= 10 && (letters.replace(/[^\p{Lu}]/gu, "").length / letters.length) * 100 > p.caps) why = t("trop de majuscules", "too many caps");
    if (!why && p.emojis && (content.match(EMOJI) || []).length > p.emojis) why = t("trop d'emojis", "too many emojis");
    const words = content.trim() ? content.trim().split(/\s+/).length : 0;
    if (!why && p.words && words > p.words) why = t(`message trop long (${words} mots, max ${p.words})`, `message too long (${words} words, max ${p.words})`);
    if (!why) return false;

    spam.delete(message.author.id);
    const isFlood = why === t("spam", "spam");
    const isRepeat = why === t("messages répétés", "repeated messages");
    const isMentions = why === t("trop de mentions", "too many mentions");
    // a flood: its messages are removed when "nettoyage" is on. A single bad message (caps, emojis, mentions) is always removed.
    const targets = isFlood ? recent.map((x) => x.message) : isRepeat ? same.map((x) => x.message) : [message];
    if (p.clean || !(isFlood || isRepeat)) for (const m of targets) await Promise.resolve(m?.delete?.()).catch(() => {});
    // the sanction is for floods and mass mentions; too many caps or emojis only lose the message
    const done = isFlood || isRepeat || isMentions ? await punish(message, p, `anti-spam: ${why}`) : "";
    await notice(message, t(`🔇 ${who} : ${why}${done ? ` (${done})` : ""}.`, `🔇 ${who}: ${why}${done ? ` (${done})` : ""}.`));
    await log(message.guild, `🔇 **Anti-spam** ${message.author} <#${message.channelId}>  ·  ${why}`, 0xe67e22);
    return true;
  }

  /* ---------- application tickets: become a middleman, or ask for access to the VIP channels ---------- */
  const appStaff = (member) => Boolean(member?.permissions?.has?.(P.Administrator) || member?.permissions?.has?.(P.ManageGuild) || (db.cfg.apps.staffRoleId && member?.roles?.cache?.has?.(db.cfg.apps.staffRoleId)));
  const APP_KINDS = {
    mm: {
      color: 0x19c7a0,
      title: () => t("🛡️  Candidature middleman", "🛡️  Middleman application"),
      modal: () => t("Devenir middleman", "Become a middleman"),
      inputs: () => [
        ["experience", t("Ton expérience comme middleman", "Your experience as a middleman"), TextInputStyle.Paragraph, true, 600],
        ["deals", t("Nombre de deals / vouches (avec preuves)", "Number of deals / vouches (with proof)"), TextInputStyle.Paragraph, true, 600],
        ["availability", t("Tes disponibilités et ton fuseau horaire", "Your availability and time zone"), TextInputStyle.Short, true, 200],
        ["why", t("Pourquoi toi ?", "Why you?"), TextInputStyle.Paragraph, false, 500],
      ],
      channelName: (name) => `mm-candidature-${name}`,
    },
    trade: {
      color: 0xf1c40f,
      title: () => t("💎  Demande d'accès : VIP", "💎  Access request: VIP"),
      modal: () => t("Accès VIP", "VIP access"),
      inputs: () => [
        ["why", t("Pourquoi veux-tu l'accès VIP ?", "Why do you want VIP access?"), TextInputStyle.Paragraph, true, 600],
        ["proof", t("Preuves (vouches, liens, captures)", "Proof (vouches, links, screenshots)"), TextInputStyle.Paragraph, true, 600],
      ],
      channelName: (name) => `acces-trade-${name}`,
    },
    claim: {
      color: 0xe67e22,
      title: () => t(`🎁  Réclamer ${db.cfg.apps.claim.reward}`, `🎁  Claim ${db.cfg.apps.claim.reward}`),
      modal: () => t(`Réclamer ${db.cfg.apps.claim.reward}`, `Claim ${db.cfg.apps.claim.reward}`),
      inputs: () => [["roblox", t("Ton pseudo Roblox", "Your Roblox username"), TextInputStyle.Short, true, 60]],
      channelName: (name) => `reclame-${String(db.cfg.apps.claim.reward).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 20) || "recompense"}-${name}`,
    },
    shop: {
      color: 0x9b59b6,
      title: () => t("🛍️  Demande d'accès : Shop VIP", "🛍️  Access request: VIP Shop"),
      modal: () => t("Accès Shop VIP", "VIP Shop access"),
      inputs: () => [
        ["why", t("Pourquoi veux-tu l'accès au Shop VIP ?", "Why do you want access to the VIP Shop?"), TextInputStyle.Paragraph, true, 600],
        ["proof", t("Preuves (vouches, liens, captures)", "Proof (vouches, links, screenshots)"), TextInputStyle.Paragraph, true, 600],
      ],
      channelName: (name) => `acces-shop-${name}`,
    },
  };
  /* "" when the person may claim, otherwise the refusal. The xp is not spent, but each person claims once. */
  function claimGate(userId) {
    const c = db.cfg.apps.claim;
    const xp = db.xp[userId] || 0;
    if (db.claims[userId]?.status === "accepted") return no(t(`Tu as déjà réclamé **${c.reward}**. Une seule réclamation par personne.`, `You already claimed **${c.reward}**. One claim per person.`));
    if (xp < c.xp) {
      return no(t(`Il te faut **${c.xp} XP** pour réclamer **${c.reward}**.\nTu as **${xp} XP** (il t'en manque **${c.xp - xp}**).\n${bar(xp, c.xp, 14)}  ${Math.floor((xp / c.xp) * 100)} %\n\n💬 Parle dans le chat et 🎙️ reste en vocal avec d'autres membres pour gagner de l'XP : sois actif !`, `You need **${c.xp} XP** to claim **${c.reward}**.\nYou have **${xp} XP** (**${c.xp - xp}** missing).\n${bar(xp, c.xp, 14)}  ${Math.floor((xp / c.xp) * 100)}%\n\n💬 Talk in the chat and 🎙️ stay in voice with other members to earn XP: be active!`));
    }
    return "";
  }
  const appRow = (...buttons) => new ActionRowBuilder().addComponents(buttons);
  const appButton = (id, label, style, emoji) => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style).setEmoji(emoji);
  const appTicketOf = (channel) => {
    const m = String(channel?.topic || "").match(/^app-ticket:(\w+):(mm|trade|shop|claim)$/);
    return m ? { userId: m[1], kind: m[2] } : null;
  };

  /* The panels people click to open a ticket. */
  /* One panel per index, each with its own button. */
  function indexPanel(index) {
    const hex = parseInt(index.c[1].slice(1), 16);
    const e = embed(hex)
      .setTitle(`${index.emoji}  Index ${index.label}`)
      .setDescription(t(`Il te manque l'index **${index.label}** ? Ouvre un ticket : le staff s'en occupe avec toi.`, `Missing the **${index.label}** index? Open a ticket: staff handles it with you.`))
      .addFields({ name: t("💰  Prix", "💰  Price"), value: db.cfg.index.prices[index.id] ? `**${db.cfg.index.prices[index.id]}**` : t("*à demander dans le ticket*", "*ask in the ticket*"), inline: false }, { name: t("🔒  Caution", "🔒  Deposit"), value: db.cfg.index.cautions[index.id] ? `**${db.cfg.index.cautions[index.id]}**` : t("*à demander dans le ticket*", "*ask in the ticket*"), inline: false }, { name: t("🚨  Anti-arnaque", "🚨  Anti-scam"), value: t("Ne donne **rien** en dehors de ton ticket.", "Give **nothing** outside your ticket.") })
      .setImage(`attachment://index-${index.id}.png`);
    const file = new AttachmentBuilder(gfx.banner("AZARI", `INDEX ${index.label.toUpperCase()}`, index.c[0], index.c[1]), { name: `index-${index.id}.png` });
    const row = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`ix:open:${index.id}`).setLabel(t("Ouvrir un ticket", "Open a ticket")).setEmoji(index.emoji).setStyle(ButtonStyle.Success));
    return { embeds: [e], components: [row], files: [file] };
  }
  /* After a price change: every panel of that index already posted shows the new price. Deleted panels are forgotten. */
  async function refreshIndexPanels(index) {
    const list = db.cfg.index.panels[index.id] || [];
    const keep = [];
    let updated = 0;
    for (const p of list) {
      const channel = await Promise.resolve(client?.channels?.fetch?.(p.c)).catch(() => null);
      const message = channel ? await Promise.resolve(channel.messages?.fetch?.(p.m)).catch(() => null) : null;
      if (!message) continue; // the channel or the message is gone: forget it
      const { embeds, components } = indexPanel(index);
      const ok1 = await Promise.resolve(message.edit({ embeds, components })).then(() => true).catch(() => false);
      if (ok1) updated++;
      keep.push(p);
    }
    db.cfg.index.panels[index.id] = keep;
    save();
    return updated;
  }
  H.ticketpanel = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    const type = i.options.getString("type");
    if (type === "index") {
      const one = INDEXES.find((x) => x.id === i.options.getString("index"));
      const list = one ? [one] : INDEXES;
      if (list.length > 1) await i.deferReply({ flags: ephemeral });
      for (const index of list) {
        const message = await i.channel.send(indexPanel(index));
        const posted = (db.cfg.index.panels[index.id] ||= []);
        if (message?.id) posted.push({ c: i.channel.id, m: message.id });
        if (posted.length > 10) posted.splice(0, posted.length - 10);
      }
      save();
      const done = ok(one ? t(`Panel ${one.emoji} ${one.label} posté.`, `${one.emoji} ${one.label} panel posted.`) : t(`${list.length} panels d'index postés (un par index).`, `${list.length} index panels posted (one per index).`));
      return list.length > 1 ? i.editReply(done) : reply(i, done);
    }
    const access = db.cfg.apps.access;
    const embedFor = {
      middleman: () =>
        embed(0x19c7a0)
          .setTitle(t("🛡️  Devenir middleman", "🛡️  Become a middleman"))
          .setDescription(t("Tu veux rejoindre l'équipe middleman ? Dépose ta candidature : le staff la lit et te répond dans ton ticket.\n\n**À préparer :** ton expérience, tes deals ou vouches avec preuves, tes disponibilités.", "Do you want to join the middleman team? Send your application: staff reads it and answers in your ticket.\n\n**Get ready:** your experience, your deals or vouches with proof, your availability."))
          .addFields({ name: t("1️⃣  Postule", "1️⃣  Apply"), value: t("Appuie sur le bouton et remplis le formulaire.", "Press the button and fill in the form."), inline: true }, { name: t("2️⃣  Le staff étudie", "2️⃣  Staff reviews"), value: t("Tu reçois la décision dans le ticket.", "You get the decision in the ticket."), inline: true }, { name: t("3️⃣  Bienvenue", "3️⃣  Welcome"), value: t("Si tu es accepté, tu reçois le rôle middleman.", "If accepted, you get the middleman role."), inline: true })
          .setImage("attachment://apps-middleman.png"),
      index: () =>
        embed(0xf1c40f)
          .setTitle(t("📖  Index", "📖  Index"))
          .setDescription(t("Il te manque une mutation dans ton **index** ? Choisis-la dans le menu ci-dessous : un ticket privé s'ouvre avec le staff.", "Missing a mutation in your **index**? Pick it in the menu below: a private ticket opens with the staff."))
          .addFields({ name: t("✨  Index disponibles", "✨  Available indexes"), value: INDEXES.map((x) => `${x.emoji} ${x.label}`).join("  ·  ") }, { name: t("🚨  Anti-arnaque", "🚨  Anti-scam"), value: t("Ne donne **rien** en dehors de ton ticket, et seulement au staff annoncé dedans.", "Give **nothing** outside your ticket, and only to the staff announced in it.") })
          .setFooter({ text: t(`${db.indexStats.done} index terminé(s)`, `${db.indexStats.done} index done`) })
          .setImage("attachment://apps-index.png"),
      crosstrade: () =>
        embed(0x19c7a0)
          .setTitle(t("🔁  Cross-trade", "🔁  Cross-trade"))
          .setDescription(t("Échange un objet contre un autre **sans risque** : un **middleman** reçoit les deux objets, vérifie, puis remet chacun à l'autre.", "Swap one item for another **safely**: a **middleman** receives both items, checks them, then hands each one to the other person."))
          .addFields(
            { name: t("1️⃣  Ouvre", "1️⃣  Open"), value: t("Ouvre un ticket et ajoute l'autre personne.", "Open a ticket and add the other person."), inline: true },
            { name: t("2️⃣  Offres", "2️⃣  Offers"), value: t("Chacun écrit son offre, puis confirme.", "Each person writes their offer, then confirms."), inline: true },
            { name: t("3️⃣  Middleman", "3️⃣  Middleman"), value: t("Il prend le ticket, reçoit les objets, les remet.", "He takes the ticket, receives the items, hands them over."), inline: true },
            { name: t("🚨  Anti-arnaque", "🚨  Anti-scam"), value: t("Ne donne **rien** avant que le middleman soit **annoncé dans le ticket**, et jamais en dehors du ticket.", "Give **nothing** before the middleman is **announced in the ticket**, and never outside the ticket."), inline: false }
          )
          .addFields(ctCats().length ? [{ name: t("💎  Valeurs de trade", "💎  Trade values"), value: ctCats().map((x) => `• ${x.label}`).join("\n").slice(0, 1024), inline: false }] : [])
          .setFooter({ text: t(`${db.crossStats.done} cross-trade(s) terminé(s)`, `${db.crossStats.done} cross-trade(s) completed`) })
          .setImage("attachment://apps-crosstrade.png"),
      claim: () => {
        const c = db.cfg.apps.claim;
        const lv = db.cfg.levels;
        return embed(0xe67e22)
          .setTitle(t(`🎁  Réclame ${c.reward}`, `🎁  Claim ${c.reward}`))
          .setDescription(t(`Tu as **${c.xp} XP** ? Tu peux réclamer la récompense **${c.reward}** en ouvrant un ticket. Sans assez d'XP, le ticket est refusé.\nUne seule réclamation par personne.`, `Do you have **${c.xp} XP**? You can claim the **${c.reward}** reward by opening a ticket. Without enough XP the ticket is refused.\nOne claim per person.`))
          .addFields(
            { name: t("💬  Chat", "💬  Chat"), value: t("Parle dans le chat : de l'XP à chaque message (1 par minute).", "Talk in the chat: XP for every message (one per minute)."), inline: true },
            { name: t("🎙️  Vocal", "🎙️  Voice"), value: lv.voiceOn && lv.voiceXp > 0 ? t(`Reste en vocal avec d'autres membres : **${lv.voiceXp} XP par minute**.`, `Stay in voice with other members: **${lv.voiceXp} XP per minute**.`) : t("Pas d'XP en vocal pour le moment.", "No voice XP for now."), inline: true },
            { name: t("🧭  Sois actif", "🧭  Be active"), value: t("Seuls ceux qui restent vraiment actifs gagnent : seul dans un vocal ou en sourdine, rien.", "Only people who really stay active earn: alone in a voice channel or deafened earns nothing."), inline: false }
          )
          .setImage("attachment://apps-claim.png");
      },
      access: () =>
        embed(0xf1c40f)
          .setTitle(t("🔑  Accès aux salons VIP", "🔑  VIP channel access"))
          .setDescription(t("Tu veux accéder à un salon réservé ? Ouvre un ticket pour le salon voulu : le staff vérifie ta demande et t'ouvre l'accès.", "Want access to a restricted channel? Open a ticket for the channel you want: staff checks your request and opens it for you."))
          .addFields({ name: `💎  ${access.trade.label}`, value: t("Trade des objets rares entre membres de confiance.", "Trade rare items between trusted members."), inline: true }, { name: `🛍️  ${access.shop.label}`, value: t("Vends et achète dans le shop réservé.", "Sell and buy in the restricted shop."), inline: true })
          .setImage("attachment://apps-access.png"),
    };
    const banners = { middleman: ["MIDDLEMAN APPLICATION", "#0b4d3c", "#19c7a0", "apps-middleman.png"], access: ["VIP ACCESS", "#5a3a08", "#c9871f", "apps-access.png"], claim: [`${String(db.cfg.apps.claim.reward).toUpperCase()} REWARD`, "#5a2a08", "#e08a1e", "apps-claim.png"], crosstrade: ["CROSS-TRADE", "#0b4d3c", "#19c7a0", "apps-crosstrade.png"], index: ["INDEX", "#5a3a05", "#f1c40f", "apps-index.png"] }[type];
    const file = new AttachmentBuilder(gfx.banner("AZARI", banners[0], banners[1], banners[2], type === "crosstrade" ? "swap" : undefined), { name: banners[3] });
    const row =
      type === "middleman"
        ? appRow(appButton("ap:open:mm", t("Postuler comme middleman", "Apply as a middleman"), ButtonStyle.Success, "📝"))
        : type === "index"
          ? new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId("ix:pick").setPlaceholder(t("📖 Choisis ton index", "📖 Pick your index")).addOptions(INDEXES.map((x) => ({ label: x.label, value: x.id, emoji: x.emoji }))))
        : type === "crosstrade"
          ? appRow(appButton("ct:open", t("Ouvrir un cross-trade", "Open a cross-trade"), ButtonStyle.Success, "🔁"))
          : type === "claim"
          ? appRow(appButton("ap:open:claim", t(`Réclamer ${db.cfg.apps.claim.reward}`, `Claim ${db.cfg.apps.claim.reward}`), ButtonStyle.Success, "🎁"), appButton("ap:myxp", t("Mon XP", "My XP"), ButtonStyle.Secondary, "📊"))
          : appRow(appButton("ap:open:trade", access.trade.label, ButtonStyle.Primary, "💎"), appButton("ap:open:shop", access.shop.label, ButtonStyle.Primary, "🛍️"));
    await i.channel.send({ embeds: [embedFor[type]()], components: [row], files: [file] });
    return reply(i, ok(t("Panneau posté.", "Panel posted.")));
  };

  /* /apps: who handles the tickets, which role / channels they give. */
  H.apps = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    const a = db.cfg.apps;
    const sub = i.options.getSubcommand();
    if (sub === "staff" || sub === "mmrole") {
      const role = i.options.getRole("role");
      a[sub === "staff" ? "staffRoleId" : "mmRoleId"] = role?.id || "";
      save();
      if (sub === "staff") return reply(i, ok(role ? t(`${role} voit et traite maintenant ces tickets.`, `${role} now sees and handles these tickets.`) : t("Plus de rôle staff : seuls les administrateurs les traitent.", "No staff role: only administrators handle them.")));
      return reply(i, ok(role ? t(`${role} sera donné aux candidatures middleman acceptées.`, `${role} will be given to accepted middleman applications.`) : t("Aucun rôle donné automatiquement : le staff le donne à la main.", "No role given automatically: staff gives it by hand.")));
    }
    if (sub === "category") {
      const cat = i.options.getChannel("categorie");
      a.categoryId = cat?.id || "";
      save();
      return reply(i, ok(cat ? t(`Les tickets seront créés dans ${cat}.`, `Tickets will be created in ${cat}.`) : t("Les tickets seront créés sans catégorie.", "Tickets will be created with no category.")));
    }
    if (sub === "access") {
      const kind = i.options.getString("type");
      const role = i.options.getRole("role");
      const channel = i.options.getChannel("salon");
      if (!role && !channel) return reply(i, no(t("Choisis un rôle, un salon, ou les deux.", "Pick a role, a channel, or both.")));
      if (role) a.access[kind].roleId = role.id;
      if (channel) a.access[kind].channelId = channel.id;
      save();
      const bits = [role ? t(`donne maintenant ${role}`, `now gives ${role}`) : "", channel ? t(`affiche ${channel}`, `shows ${channel}`) : ""].filter(Boolean).join(t(" et ", " and "));
      return reply(i, ok(`${a.access[kind].label} ${bits}.`));
    }
    if (sub === "claim") {
      const xp = i.options.getInteger("xp");
      const reward = i.options.getString("recompense")?.trim();
      if (xp) a.claim.xp = xp;
      if (reward) a.claim.reward = reward;
      save();
      return reply(i, ok(t(`Réclamation : **${a.claim.reward}** à partir de **${a.claim.xp} XP**.`, `Claim: **${a.claim.reward}** from **${a.claim.xp} XP**.`)));
    }
    if (sub === "claimreset") {
      const user = i.options.getUser("membre");
      const had = Boolean(db.claims[user.id]);
      delete db.claims[user.id];
      save(true);
      return reply(i, had ? ok(t(`${user.username} peut réclamer à nouveau.`, `${user.username} can claim again.`)) : no(t(`${user.username} n'a aucune réclamation.`, `${user.username} has no claim.`)));
    }
    if (sub === "revoke") {
      const user = i.options.getUser("membre");
      const kind = i.options.getString("type");
      const roleId = a.access[kind].roleId;
      const channel = roleId ? null : await i.guild.channels.fetch(a.access[kind].channelId).catch(() => null);
      const person = roleId ? await i.guild.members.fetch(user.id).catch(() => null) : null;
      if (roleId && !person) return reply(i, no(t("Cette personne n'est pas sur le serveur.", "This person is not on the server.")));
      if (!roleId && !channel?.permissionOverwrites) return reply(i, no(t("Salon introuvable : vérifie-le avec `/apps access`.", "Channel not found: check it with `/apps access`.")));
      try {
        if (roleId) await person.roles.remove(roleId, `revoke by ${i.user.username}`);
        else await channel.permissionOverwrites.delete(user.id, `revoke by ${i.user.username}`);
      } catch {
        return reply(i, no(t("Je n'ai pas pu retirer l'accès (il me faut « Gérer les rôles », et mon rôle doit être au-dessus).", "I could not take the access away (I need Manage Roles, and my role must be above).")));
      }
      await log(i.guild, `🔒 **${a.access[kind].label}** ${t("retiré à", "removed from")} ${user}  ·  ${t("par", "by")} <@${i.user.id}>`, 0xe67e22);
      return reply(i, ok(t(`Accès ${a.access[kind].label} retiré à ${user.username}.`, `${a.access[kind].label} access removed from ${user.username}.`)));
    }
    const line = (label, id, mention) => `${label} ${id ? mention(id) : t("*non réglé*", "*not set*")}`;
    return i.reply({
      flags: ephemeral,
      allowedMentions: { parse: [] },
      embeds: [
        embed(0x5865f2)
          .setTitle(t("🎫  Tickets de candidature et d'accès", "🎫  Application and access tickets"))
          .setDescription(
            [
              line(t("**Rôle staff :**", "**Staff role:**"), a.staffRoleId, (id) => `<@&${id}>`),
              line(t("**Rôle middleman donné :**", "**Middleman role given:**"), a.mmRoleId, (id) => `<@&${id}>`),
              line(t("**Catégorie des tickets :**", "**Tickets category:**"), a.categoryId, (id) => `<#${id}>`),
              t(`**Réclamation :** ${a.claim.reward} à ${a.claim.xp} XP`, `**Claim:** ${a.claim.reward} at ${a.claim.xp} XP`),
              line(t(`**${a.access.trade.label} : rôle**`, `**${a.access.trade.label}: role**`), a.access.trade.roleId, (id) => `<@&${id}>`) + (a.access.trade.channelId ? `  ·  <#${a.access.trade.channelId}>` : ""),
              line(t(`**${a.access.shop.label} : rôle**`, `**${a.access.shop.label}: role**`), a.access.shop.roleId, (id) => `<@&${id}>`) + (a.access.shop.channelId ? `  ·  <#${a.access.shop.channelId}>` : ""),
            ].join("\n")
          ),
      ],
    });
  };

  /* "My XP": where the person stands against the XP needed to claim. */
  async function appMyXp(i) {
    const c = db.cfg.apps.claim;
    const xp = db.xp[i.user.id] || 0;
    const l = levelOf(xp);
    const ready = xp >= c.xp;
    return i.reply({
      flags: ephemeral,
      embeds: [
        embed(ready ? 0x57f287 : 0xe67e22)
          .setTitle(t("📊  Ton XP", "📊  Your XP"))
          .setDescription(`**${xp} / ${c.xp} XP**\n${bar(Math.min(xp, c.xp), c.xp, 16)}  ${Math.min(100, Math.floor((xp / c.xp) * 100))}${FR ? " %" : "%"}\n${t("Niveau", "Level")} **${l.level}**\n\n${ready ? t(`✅ Tu peux réclamer **${c.reward}** !`, `✅ You can claim **${c.reward}**!`) : t(`Il t'en manque **${c.xp - xp} XP** pour **${c.reward}**. 💬 Chat et 🎙️ vocal = de l'XP.`, `**${c.xp - xp} XP** to go for **${c.reward}**. 💬 Chat and 🎙️ voice = XP.`)}`),
      ],
    });
  }

  /* A button of a panel: show the form. */
  async function appOpen(i, kind) {
    const k = APP_KINDS[kind];
    if (!k) return;
    const existing = [...(i.guild.channels.cache?.values?.() || [])].find((c) => String(c.topic || "").startsWith(`app-ticket:${i.user.id}:${kind}`));
    if (existing) return reply(i, no(t(`Tu as déjà un ticket ouvert : ${existing}`, `You already have an open ticket: ${existing}`)));
    if (kind === "claim") {
      const refusal = claimGate(i.user.id);
      if (refusal) return reply(i, refusal);
    } else if (kind !== "mm" && !db.cfg.apps.access[kind]?.roleId && !db.cfg.apps.access[kind]?.channelId) return reply(i, no(t("Cette demande n'est pas encore réglée. Préviens le staff.", "This request is not set up yet. Tell the staff.")));
    const modal = new ModalBuilder().setCustomId(`ap:m:${kind}`).setTitle(k.modal().slice(0, 45));
    for (const [id, label, style, required, max] of k.inputs()) modal.addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId(id).setLabel(label.slice(0, 45)).setStyle(style).setRequired(required).setMaxLength(max)));
    return i.showModal(modal);
  }

  /* The form is sent: create the private ticket with the answers and the staff buttons. */
  async function appSubmit(i, kind) {
    const k = APP_KINDS[kind];
    if (!k) return;
    await i.deferReply({ flags: ephemeral });
    const guild = i.guild;
    const existing = [...(guild.channels.cache?.values?.() || [])].find((c) => String(c.topic || "").startsWith(`app-ticket:${i.user.id}:${kind}`));
    if (existing) return i.editReply(no(t(`Tu as déjà un ticket ouvert : ${existing}`, `You already have an open ticket: ${existing}`)));
    if (kind === "claim") {
      const refusal = claimGate(i.user.id);
      if (refusal) return i.editReply(refusal);
    }
    const a = db.cfg.apps;
    const allow = [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles];
    const overwrites = [{ id: guild.roles.everyone.id, deny: [P.ViewChannel] }, { id: i.user.id, allow }];
    if (client?.user?.id) overwrites.push({ id: client.user.id, allow: [...allow, P.EmbedLinks, P.ManageChannels, P.ManageRoles] });
    if (a.staffRoleId && guild.roles.cache?.get?.(a.staffRoleId)) overwrites.push({ id: a.staffRoleId, allow });
    const safe = String(i.user.username || "user").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 18) || "user";
    let channel;
    try {
      channel = await guild.channels.create({ name: k.channelName(safe), type: ChannelType.GuildText, parent: a.categoryId || undefined, topic: `app-ticket:${i.user.id}:${kind}`, permissionOverwrites: overwrites, reason: `${kind} ticket` });
    } catch (error) {
      console.error("⚠️ Application ticket error:", error?.message || error);
      return i.editReply(no(t("Je n'ai pas pu créer le ticket (il me faut « Gérer les salons »).", "I could not create the ticket (I need Manage Channels).")));
    }
    if (kind === "claim") {
      db.claims[i.user.id] = { status: "pending", channelId: channel.id, at: Date.now() };
      save(true);
    }
    const e = embed(k.color).setTitle(k.title()).setDescription(t(`Demande de <@${i.user.id}>. Le staff va la lire et te répondre ici.`, `Request from <@${i.user.id}>. Staff will read it and answer here.`)).setThumbnail(i.user.displayAvatarURL?.() || null);
    for (const [id, label] of k.inputs()) {
      const value = i.fields.getTextInputValue(id)?.trim();
      if (value) e.addFields({ name: label.slice(0, 256), value: value.slice(0, 1000) });
    }
    if (kind === "claim") e.addFields({ name: "XP", value: `**${db.xp[i.user.id] || 0}** / ${a.claim.xp}`, inline: true }, { name: t("Récompense", "Reward"), value: a.claim.reward, inline: true });
    else if (kind !== "mm") e.addFields({ name: t("Salon demandé", "Requested channel"), value: `<#${a.access[kind].channelId}>`, inline: true });
    e.addFields({ name: t("Statut", "Status"), value: t("⏳ En attente du staff", "⏳ Waiting for staff"), inline: true });
    const staffPing = a.staffRoleId ? `<@&${a.staffRoleId}> ` : "";
    await channel.send({
      content: `${staffPing}<@${i.user.id}>`,
      embeds: [e],
      components: [appRow(appButton("ap:acc", t("Accepter", "Accept"), ButtonStyle.Success, "✅"), appButton("ap:dec", t("Refuser", "Decline"), ButtonStyle.Danger, "✖️"), appButton("ap:close", t("Fermer", "Close"), ButtonStyle.Secondary, "🔒"))],
      allowedMentions: { users: [i.user.id], roles: a.staffRoleId ? [a.staffRoleId] : [] },
    });
    await log(guild, `🎫 **${k.title().replace(/^\S+\s+/, "")}**  ·  <@${i.user.id}>  ·  ${channel}`, 0x3498db, "ticket");
    return i.editReply(ok(t(`Ticket créé : ${channel}`, `Ticket created: ${channel}`)));
  }

  /* Accept: the middleman role is given, or the requested channel is opened. */
  async function appAccept(i) {
    const info = appTicketOf(i.channel);
    if (!info) return reply(i, no(t("Ce n'est pas un ticket de candidature.", "This is not an application ticket.")));
    if (!appStaff(i.member)) return reply(i, no(t("Réservé au staff.", "Staff only.")));
    const a = db.cfg.apps;
    const member = await i.guild.members.fetch(info.userId).catch(() => null);
    if (!member) return reply(i, no(t("Cette personne a quitté le serveur.", "This person left the server.")));
    let done;
    try {
      if (info.kind === "mm") {
        if (a.mmRoleId) {
          await member.roles.add(a.mmRoleId, `middleman application accepted by ${i.user.username}`);
          done = t(`Bienvenue dans l'équipe middleman ! Le rôle <@&${a.mmRoleId}> t'a été donné.`, `Welcome to the middleman team! You were given <@&${a.mmRoleId}>.`);
        } else done = t("Bienvenue dans l'équipe middleman ! Le staff va te donner ton rôle.", "Welcome to the middleman team! Staff will give you your role.");
      } else if (info.kind === "claim") {
        db.claims[info.userId] = { ...(db.claims[info.userId] || {}), status: "accepted", at: Date.now(), by: i.user.id };
        save(true);
        done = t(`Ta réclamation de **${a.claim.reward}** est validée : le staff te le remet en jeu.`, `Your claim of **${a.claim.reward}** is approved: staff gives it to you in the game.`);
      } else {
        const grant = a.access[info.kind];
        const seen = grant.channelId ? t(` Tu peux maintenant voir <#${grant.channelId}>.`, ` You can now see <#${grant.channelId}>.`) : "";
        if (grant.roleId) {
          await member.roles.add(grant.roleId, `${info.kind} access accepted by ${i.user.username}`);
          done = t(`Accès **${grant.label}** accordé : le rôle <@&${grant.roleId}> t'a été donné.${seen}`, `**${grant.label}** access granted: you were given <@&${grant.roleId}>.${seen}`);
        } else {
          const target = await i.guild.channels.fetch(grant.channelId).catch(() => null);
          if (!target?.permissionOverwrites) return reply(i, no(t(`Le salon ${grant.label} est introuvable. Règle-le avec \`/apps access\`.`, `The ${grant.label} channel was not found. Set it with \`/apps access\`.`)));
          await target.permissionOverwrites.edit(info.userId, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true }, { reason: `${info.kind} access accepted by ${i.user.username}` });
          done = t(`Accès **${grant.label}** accordé.${seen}`, `**${grant.label}** access granted.${seen}`);
        }
      }
    } catch (error) {
      console.error("⚠️ Application accept error:", error?.message || error);
      return reply(i, no(t("Je n'ai pas pu appliquer la décision (permissions du bot : « Gérer les rôles » et « Gérer les salons », et mon rôle doit être au-dessus).", "I could not apply the decision (bot permissions: Manage Roles and Manage Channels, and my role must be above).")));
    }
    const base = i.message.embeds?.[0]?.toJSON?.() || {};
    const updated = EmbedBuilder.from(base).setColor(0x57f287).setFields((base.fields || []).filter((f) => f.name !== t("Statut", "Status")).concat({ name: t("Statut", "Status"), value: t(`✅ Accepté par <@${i.user.id}>`, `✅ Accepted by <@${i.user.id}>`), inline: true }));
    await i.update({ embeds: [updated], components: [appRow(appButton("ap:close", t("Fermer le ticket", "Close the ticket"), ButtonStyle.Secondary, "🔒"))] });
    await i.channel.send({ content: `<@${info.userId}>`, embeds: [embed(0x57f287).setDescription(`✅ ${done}`)], allowedMentions: { users: [info.userId] } }).catch(() => {});
    await log(i.guild, `✅ **${APP_KINDS[info.kind].title().replace(/^\S+\s+/, "")}**  ·  <@${info.userId}>  ·  ${t("accepté par", "accepted by")} <@${i.user.id}>`, 0x2ecc71, "ticket");
  }

  /* Decline: ask the reason first. */
  async function appDecline(i) {
    if (!appTicketOf(i.channel)) return reply(i, no(t("Ce n'est pas un ticket de candidature.", "This is not an application ticket.")));
    if (!appStaff(i.member)) return reply(i, no(t("Réservé au staff.", "Staff only.")));
    return i.showModal(new ModalBuilder().setCustomId("ap:m:dec").setTitle(t("Refuser", "Decline")).addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId("reason").setLabel(t("Raison (vue par la personne)", "Reason (seen by the person)")).setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(500))));
  }
  async function appDeclined(i) {
    const info = appTicketOf(i.channel);
    if (!info) return reply(i, no(t("Ce n'est pas un ticket de candidature.", "This is not an application ticket.")));
    if (!appStaff(i.member)) return reply(i, no(t("Réservé au staff.", "Staff only.")));
    const reason = i.fields.getTextInputValue("reason")?.trim() || t("Aucune raison donnée.", "No reason given.");
    if (info.kind === "claim" && db.claims[info.userId]?.status !== "accepted") {
      delete db.claims[info.userId]; // declined: the person may try again
      save(true);
    }
    const base = i.message?.embeds?.[0]?.toJSON?.() || {};
    const updated = EmbedBuilder.from(base).setColor(0xed4245).setFields((base.fields || []).filter((f) => f.name !== t("Statut", "Status")).concat({ name: t("Statut", "Status"), value: t(`✖️ Refusé par <@${i.user.id}>`, `✖️ Declined by <@${i.user.id}>`), inline: true }));
    const closeRow = appRow(appButton("ap:close", t("Fermer le ticket", "Close the ticket"), ButtonStyle.Secondary, "🔒"));
    if (i.isFromMessage?.()) await i.update({ embeds: [updated], components: [closeRow] });
    else {
      await i.message?.edit?.({ embeds: [updated], components: [closeRow] }).catch(() => {});
      await i.reply({ content: ok(t("Décision enregistrée.", "Decision saved.")), flags: ephemeral });
    }
    await i.channel.send({ content: `<@${info.userId}>`, embeds: [embed(0xed4245).setDescription(t(`✖️ Ta demande est refusée.\n**Raison :** ${reason}`, `✖️ Your request was declined.\n**Reason:** ${reason}`))], allowedMentions: { users: [info.userId] } }).catch(() => {});
    await log(i.guild, `✖️ **${APP_KINDS[info.kind].title().replace(/^\S+\s+/, "")}**  ·  <@${info.userId}>  ·  ${t("refusé par", "declined by")} <@${i.user.id}>  ·  ${reason}`, 0xed4245, "ticket");
  }

  async function appClose(i) {
    const info = appTicketOf(i.channel);
    if (!info) return reply(i, no(t("Ce n'est pas un ticket de candidature.", "This is not an application ticket.")));
    if (i.user.id !== info.userId && !appStaff(i.member)) return reply(i, no(t("Seule la personne ou le staff peut fermer ce ticket.", "Only the person or staff can close this ticket.")));
    if (info.kind === "claim" && db.claims[info.userId]?.status !== "accepted") {
      delete db.claims[info.userId]; // closed with no decision: the claim is given back
      save(true);
    }
    await i.deferUpdate().catch(() => {}); // acknowledged with no message: the channel is gone right away
    await log(i.guild, `🔒 ${t("Ticket fermé", "Ticket closed")}  ·  <@${info.userId}>  ·  ${t("par", "by")} <@${i.user.id}>`, 0x747f8d, "ticket");
    await saveTranscript(i.channel, i.user).catch(() => false);
    delete db.idle[i.channel.id];
    await i.channel.delete("application ticket closed").catch((error) => console.error("⚠️ Could not delete the ticket:", error?.message || error));
  }

  /* ---------- index tickets: the person picks a mutation in the panel, a private ticket opens with the staff ---------- */
  const INDEXES = [
    { id: "gold", emoji: "🟡", label: "Gold", c: ["#5a3a05", "#f1c40f"] },
    { id: "diamond", emoji: "💎", label: "Diamond", c: ["#0b3a5a", "#5ad1ff"] },
    { id: "candy", emoji: "🍬", label: "Candy", c: ["#5a0b3a", "#ff7ac8"] },
    { id: "lava", emoji: "🌋", label: "Lava", c: ["#4a0b05", "#ff5a1f"] },
    { id: "galaxy", emoji: "🌌", label: "Galaxy", c: ["#160b4a", "#7c4dff"] },
    { id: "yinyang", emoji: "☯️", label: "Yin Yang", c: ["#111111", "#9aa5bd"] },
    { id: "radioactive", emoji: "☢️", label: "Radioactive", c: ["#1f4a05", "#7cff3d"] },
    { id: "cursed", emoji: "😈", label: "Cursed", c: ["#2a0505", "#c0392b"] },
    { id: "rainbow", emoji: "🌈", label: "Rainbow", c: ["#5a0b5a", "#ffb02e"] },
    { id: "divine", emoji: "✨", label: "Divine", c: ["#5a4a05", "#fff3b0"] },
    { id: "cyber", emoji: "🤖", label: "Cyber", c: ["#05304a", "#00e0ff"] },
    { id: "phantom", emoji: "👻", label: "Phantom", c: ["#2a2a3a", "#c8c8ff"] },
    { id: "crystal", emoji: "💜", label: "Crystal", c: ["#3a0b5a", "#c56bff"] },
    { id: "eclipse", emoji: "🌑", label: "Eclipse", c: ["#050510", "#4b4b6e"] },
  ];
  const ixTicketOf = (channel) => {
    const m = /^ix-ticket:(\d+|[A-Za-z0-9_-]+):([a-z]+)$/.exec(String(channel?.topic || ""));
    return m ? { userId: m[1], index: INDEXES.find((x) => x.id === m[2]) || null } : null;
  };
  /* The people who do an index: its role (if any). Staff always can too. */
  const ixRole = (index) => (index ? db.cfg.index.roles[index.id] || "" : "");
  const ixCanHandle = (member, index) => appStaff(member) || Boolean(ixRole(index) && member?.roles?.cache?.has?.(ixRole(index)));

  /* ---------- /emoji: animated server emojis (the server's pack, or a text in the same style) ---------- */
  const EMOJI_STYLE_LABELS = { rainbow: t("🌈 Arc-en-ciel", "🌈 Rainbow"), shine: t("✨ Reflet", "✨ Shine"), pulse: t("💓 Pulsation", "💓 Pulse"), bounce: t("🦘 Rebond", "🦘 Bounce"), spin: t("🪙 Pièce qui tourne", "🪙 Coin spin"), rotate: t("🌀 Rotation", "🌀 Rotate"), shake: t("😡 Tremblement", "😡 Shake"), glitch: t("⚡ Glitch", "⚡ Glitch"), fire: t("🔥 Feu", "🔥 Fire") };
  const EMOJI_COLOR_LABELS = { violet: t("💜 Violet (Azari)", "💜 Purple (Azari)"), or: t("🟡 Or", "🟡 Gold"), feu: t("🔥 Feu", "🔥 Fire"), glace: t("🧊 Glace", "🧊 Ice"), vert: t("🟢 Vert", "🟢 Green"), rose: t("🌸 Rose", "🌸 Pink"), blanc: t("⚪ Blanc", "⚪ White"), rainbow: t("🌈 Arc-en-ciel", "🌈 Rainbow") };
  const emojiPending = new Map(); // id -> { buf, name, opts, user, at }
  const emojiName = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "").slice(0, 32);
  /* the 24 frames, drawn a few at a time so the bot keeps answering meanwhile */
  async function renderEmoji(sprite, style) {
    const frames = [];
    for (let k = 0; k < 24; k++) {
      frames.push(gfx.emojiFrame(sprite, style, k / 24, 3));
      if (k % 4 === 3) await new Promise((r) => setImmediate(r));
    }
    let buf = gfx.encodeGifAlpha(frames, 5);
    if (buf.length > 250_000) buf = gfx.encodeGifAlpha(frames.filter((_, k) => k % 2 === 0), 10); // Discord's limit is 256 KB
    return buf;
  }
  const emojiError = (error) => {
    const code = error?.code;
    if (code === 30008) return t("Le serveur n'a plus de place pour les emojis animés. Supprime-en ou booste le serveur pour avoir plus de places.", "The server has no room left for animated emojis. Delete some or boost the server for more slots.");
    if (code === 50013) return t("Il me manque la permission **Gérer les expressions** (emojis).", "I am missing the **Manage Expressions** permission (emojis).");
    if (code === 50045 || code === 50138) return t("L'image est trop lourde pour Discord.", "The picture is too big for Discord.");
    return t(`Discord a refusé l'emoji (${error?.message || error}).`, `Discord refused the emoji (${error?.message || error}).`);
  };
  const emojiTag = (e) => `<${e.animated ? "a" : ""}:${e.name}:${e.id}>`;
  function emojiPreview(id) {
    const p = emojiPending.get(id);
    const e = embed(0x7c4dff)
      .setTitle(t("🎨  Aperçu de l'emoji", "🎨  Emoji preview"))
      .setDescription(t(`Nom : **:${p.name}:**  ·  ${EMOJI_STYLE_LABELS[p.opts.style]}  ·  ${Math.ceil(p.buf.length / 1024)} Ko\nAppuie sur **Ajouter** pour le mettre sur le serveur.`, `Name: **:${p.name}:**  ·  ${EMOJI_STYLE_LABELS[p.opts.style]}  ·  ${Math.ceil(p.buf.length / 1024)} KB\nPress **Add** to put it on the server.`))
      .setThumbnail("attachment://emoji.gif");
    const rows = [
      new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(`em:style:${id}`)
          .setPlaceholder(t("Changer l'animation", "Change the animation"))
          .addOptions(gfx.EMOJI_STYLES.map((s) => ({ label: EMOJI_STYLE_LABELS[s].replace(/^\S+\s/, ""), emoji: EMOJI_STYLE_LABELS[s].split(" ")[0], value: s, default: s === p.opts.style })))
      ),
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`em:add:${id}`).setLabel(t("Ajouter au serveur", "Add to the server")).setEmoji("✅").setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`em:no:${id}`).setLabel(t("Annuler", "Cancel")).setStyle(ButtonStyle.Secondary)
      ),
    ];
    return { embeds: [e], files: [new AttachmentBuilder(p.buf, { name: "emoji.gif" })], components: rows, attachments: [] };
  }

  H.emoji = async (i) => {
    if (need_perm(i, P.ManageGuildExpressions)) return;
    const sub = i.options.getSubcommand();
    for (const [k, p] of emojiPending) if (Date.now() - p.at > 15 * 60_000) emojiPending.delete(k);
    if (sub === "pack") {
      const only = i.options.getString("emoji") || "";
      const list = gfx.EMOJI_PACK.filter((p) => !only || p.id === only);
      await i.deferReply({ flags: ephemeral });
      const existing = new Set([...(i.guild.emojis?.cache?.values?.() || [])].map((e) => e.name));
      const added = [], skipped = [], failed = [];
      for (const p of list) {
        const name = `az_${p.name}`;
        if (existing.has(name)) { skipped.push(`:${name}:`); continue; }
        try {
          const buf = await renderEmoji(gfx.emojiIconSprite(p.id), p.style);
          const e = await i.guild.emojis.create({ attachment: buf, name, reason: `/emoji pack · ${i.user.username}` });
          added.push(emojiTag(e));
        } catch (error) {
          failed.push(`**${p.label}** : ${emojiError(error)}`);
          if (error?.code === 30008 || error?.code === 50013) break; // no room / no permission: the next ones would fail too
        }
        if (list.length > 1) await i.editReply(t(`⏳ Création du pack… ${added.length + skipped.length + failed.length}/${list.length}`, `⏳ Making the pack… ${added.length + skipped.length + failed.length}/${list.length}`)).catch(() => {});
      }
      const lines = [];
      if (added.length) lines.push(ok(t(`Ajoutés : ${added.join(" ")}`, `Added: ${added.join(" ")}`)));
      if (skipped.length) lines.push(t(`↪️ Déjà sur le serveur : ${skipped.join(" ")}`, `↪️ Already on the server: ${skipped.join(" ")}`));
      if (failed.length) lines.push(...failed.map((f) => no(f)));
      return i.editReply({ content: lines.join("\n").slice(0, 2000) || no(t("Rien à ajouter.", "Nothing to add.")) });
    }
    if (sub === "texte") {
      const text = String(i.options.getString("texte") || "").trim().slice(0, 6);
      if (!text) return reply(i, no(t("Écris un texte court (1 à 6 caractères).", "Write a short text (1 to 6 characters).")));
      const opts = { text, color: i.options.getString("couleur") || "violet", bg: i.options.getString("fond") || "rond", style: i.options.getString("animation") || "shine" };
      const name = emojiName(i.options.getString("nom") || `az_${text}`);
      if (name.length < 2) return reply(i, no(t("Le nom doit faire au moins 2 lettres ou chiffres.", "The name needs at least 2 letters or digits.")));
      await i.deferReply({ flags: ephemeral });
      const buf = await renderEmoji(gfx.emojiTextSprite(opts), opts.style);
      const id = `${i.user.id.slice(-6)}${Date.now().toString(36)}`;
      emojiPending.set(id, { buf, name, opts, user: i.user.id, at: Date.now() });
      return i.editReply(emojiPreview(id));
    }
  };
  async function emojiButton(i, kind, id) {
    const p = emojiPending.get(id);
    if (!p) return reply(i, no(t("Cet aperçu a expiré. Refais `/emoji texte`.", "This preview expired. Use `/emoji texte` again.")));
    if (p.user !== i.user.id) return reply(i, no(t("Ce n'est pas ton aperçu.", "This is not your preview.")));
    if (kind === "no") {
      emojiPending.delete(id);
      return i.update({ content: t("Annulé.", "Cancelled."), embeds: [], components: [], attachments: [] });
    }
    if (kind === "style") {
      p.opts.style = gfx.EMOJI_STYLES.includes(i.values?.[0]) ? i.values[0] : p.opts.style;
      await i.deferUpdate();
      p.buf = await renderEmoji(gfx.emojiTextSprite(p.opts), p.opts.style);
      return i.editReply(emojiPreview(id));
    }
    if (kind === "add") {
      if (!i.memberPermissions?.has?.(P.ManageGuildExpressions)) return reply(i, no(t("Il faut la permission Gérer les expressions.", "You need the Manage Expressions permission.")));
      await i.deferUpdate();
      try {
        const e = await i.guild.emojis.create({ attachment: p.buf, name: p.name, reason: `/emoji texte · ${i.user.username}` });
        emojiPending.delete(id);
        return i.editReply({ content: ok(t(`Emoji ajouté : ${emojiTag(e)}  \`:${e.name}:\``, `Emoji added: ${emojiTag(e)}  \`:${e.name}:\``)), embeds: [], components: [], attachments: [] });
      } catch (error) {
        return i.followUp({ content: no(emojiError(error)), flags: ephemeral });
      }
    }
  }

  /* ---------- supporter roles: the server tag next to the name, and a text (like /azari) in the custom status ---------- */
  const hasPresence = () => Boolean(client?.options?.intents?.has?.(1 << 8)); // the Presence intent (Developer Portal)
  /* true when the member shows THIS server's tag next to their name */
  /* The tag is not always sent with every member update: the profile is read again from Discord (at most every 10 minutes per person). */
  const userRead = new Map();
  async function freshUser(member, force = false) {
    const id = member?.user?.id;
    if (!id || member.user.bot || (!force && Date.now() - (userRead.get(id) || 0) < 2 * 60_000)) return false;
    userRead.set(id, Date.now());
    if (userRead.size > 5000) userRead.delete(userRead.keys().next().value);
    const user = await Promise.resolve(client?.users?.fetch?.(id, { force: true })).catch(() => null);
    if (user && user !== member.user && "primaryGuild" in user) member.user.primaryGuild = user.primaryGuild;
    return Boolean(user);
  }
  const wearsTag = (member) => {
    const pg = member?.user?.primaryGuild;
    return Boolean(pg && pg.identityGuildId === member.guild?.id && pg.identityEnabled !== false && pg.tag);
  };
  const statusText = (presence) => (presence?.activities || []).filter((a) => a.type === 4).map((a) => String(a.state || "")).join(" ");
  const statusHas = (presence) => {
    const want = String(db.cfg.supporter.statusText || "").toLowerCase().replace(/\s+/g, "");
    return Boolean(want) && statusText(presence).toLowerCase().replace(/\s+/g, "").includes(want);
  };
  /* gives or takes a role; nothing is sent to Discord when it is already right */
  async function setRole(member, roleId, want, reason) {
    if (!roleId || !member?.roles?.cache || member.user?.bot) return false;
    const has = member.roles.cache.has(roleId);
    if (want === has) return false;
    try {
      if (want) await member.roles.add(roleId, reason);
      else await member.roles.remove(roleId, reason);
      return true;
    } catch (error) {
      if (error?.code === 10011) {
        // the role was deleted: forgotten, so it is not tried again for every member
        const cfg = db.cfg.supporter;
        const kind = roleId === cfg.tagRole ? "tag" : "statut";
        if (roleId === cfg.tagRole) cfg.tagRole = "";
        if (roleId === cfg.statusRole) cfg.statusRole = "";
        save(true);
        console.error(`⚠️ Supporter: the ${kind} role was deleted, it is turned off. Choose a new one with /supporter ${kind}.`);
      } else console.error("⚠️ Supporter role:", error?.message || error);
      return false;
    }
  }
  /* a big thank-you in the chosen channel when someone starts wearing the tag or the status (once a day per person and per kind) */
  const thanked = new Map(); // in memory: two events at the same moment give one message
  async function thankSupporter(member, kind) {
    const cfg = db.cfg.supporter;
    if (!cfg.channels.length || !member) return false;
    const key = `${member.id}:${kind}`;
    const last = Math.max(thanked.get(key) || 0, cfg.thanks[key] || 0); // also kept in tools.json: a restart does not thank again
    if (Date.now() - last < 24 * 3600_000) return false;
    thanked.set(key, Date.now());
    cfg.thanks[key] = Date.now();
    for (const [k, at] of Object.entries(cfg.thanks)) if (Date.now() - at > 24 * 3600_000) delete cfg.thanks[k];
    save();
    const roleId = kind === "tag" ? cfg.tagRole : cfg.statusRole;
    const mark = kind === "tag" ? "🏷️" : "💬"; // the same in both languages: used to spot a message already posted
    /* short message, in the language of each channel */
    const card = (lang) => {
      const fr = lang !== "en";
      const what = kind === "tag" ? (fr ? "le **tag du serveur**" : "the **server tag**") : fr ? `**${cfg.statusText}** en statut` : `**${cfg.statusText}** in your status`;
      return embed(0xff4fd8)
        .setAuthor({ name: `${mark} ${fr ? "Merci" : "Thank you"} ${member.displayName || member.user?.username || ""}`.trim(), iconURL: member.user?.displayAvatarURL?.() || undefined })
        .setDescription(fr ? `💜 **Merci énormément** d'avoir mis ${what} ! Ça nous aide vraiment à grandir 🙏\nTu reçois le rôle <@&${roleId}> ✨` : `💜 **Huge thanks** for putting ${what}! It really helps us grow 🙏\nYou got the <@&${roleId}> role ✨`)
        .setThumbnail(member.user?.displayAvatarURL?.({ size: 128 }) || null);
    };
    let sent = 0;
    for (const id of [...new Set(cfg.channels)]) {
      const channel = await Promise.resolve(client?.channels?.fetch?.(id)).catch(() => null);
      if (!channel?.send) continue;
      // already thanked there a moment ago (by another copy of the bot that is still running, for example): not twice
      const recent = await Promise.resolve(channel.messages?.fetch?.({ limit: 15 })).catch(() => null);
      const twice = [...(recent?.values?.() || [])].some((m) => m.author?.id === client?.user?.id && m.content === `${member}` && Date.now() - (m.createdTimestamp || 0) < 30 * 60_000 && String(m.embeds?.[0]?.author?.name || "").startsWith(mark));
      if (twice) continue;
      if ((await channel.send({ content: `${member}`, embeds: [card(cfg.langs[id] || (FR ? "fr" : "en"))], allowedMentions: { users: [member.id] } }).catch(() => null))) sent++;
    }
    return sent > 0;
  }
  const syncTag = async (member, quiet = false, fresh = true) => {
    if (!db.cfg.supporter.tagRole || !member || member.user?.bot) return false;
    if (fresh) await freshUser(member);
    const want = wearsTag(member);
    const changed = await setRole(member, db.cfg.supporter.tagRole, want, t("Tag du serveur", "Server tag"));
    if (changed && want && !quiet) await thankSupporter(member, "tag");
    return changed;
  };
  async function syncStatus(presence) {
    const cfg = db.cfg.supporter;
    const member = presence?.member;
    if (!cfg.statusRole || !member) return false;
    // offline: Discord does not send the status any more, the role stays until they come back
    if (!presence.status || presence.status === "offline") return false;
    const want = statusHas(presence);
    const changed = await setRole(member, cfg.statusRole, want, t(`Statut ${cfg.statusText}`, `Status ${cfg.statusText}`));
    if (changed && want && !presence.quiet) await thankSupporter(member, "status");
    return changed;
  }
  /* every 10 minutes (and on demand): every member is checked */
  let supporterScan = 0;
  async function scanSupporters(force = false, quiet = false) {
    const cfg = db.cfg.supporter;
    if (!cfg.tagRole && !cfg.statusRole) return { tag: 0, status: 0 };
    if (!force && Date.now() - supporterScan < 5 * 60_000) return null;
    supporterScan = Date.now();
    let tag = 0, status = 0, refreshed = 0;
    for (const guild of client?.guilds?.cache?.values?.() || []) {
      const members = await Promise.resolve(guild.members?.fetch?.()).catch(() => null) || guild.members?.cache;
      for (const member of members?.values?.() || []) {
        const fresh = refreshed < 60 && Date.now() - (userRead.get(member.id) || 0) >= 10 * 60_000;
        if (fresh) refreshed++;
        await syncTag(member, quiet, fresh);
        if (cfg.tagRole && wearsTag(member)) tag++;
        if (cfg.statusRole && hasPresence()) {
          const presence = guild.presences?.cache?.get?.(member.id) || member.presence;
          if (presence && presence.status && presence.status !== "offline") {
            if (statusHas(presence)) status++;
            await syncStatus({ ...presence, activities: presence.activities, status: presence.status, member, quiet });
          } else if (member.roles?.cache?.has?.(cfg.statusRole)) status++;
        }
      }
    }
    return { tag, status };
  }
  async function makeRole(guild, name, color) {
    return guild.roles.create({ name, color, mentionable: false, hoist: false, reason: t("Rôle supporter (/supporter)", "Supporter role (/supporter)") });
  }
  H.supporter = async (i) => {
    if (need_perm(i, P.ManageRoles)) return;
    const sub = i.options.getSubcommand();
    const cfg = db.cfg.supporter;
    if (sub === "voir") {
      const e = embed(0x7c4dff)
        .setTitle(t("💜  Rôles supporters", "💜  Supporter roles"))
        .addFields(
          { name: t("🏷️ Tag du serveur", "🏷️ Server tag"), value: cfg.tagRole ? `<@&${cfg.tagRole}>` : t("*coupé*", "*off*"), inline: true },
          { name: t("💌 Remerciements", "💌 Thank-yous"), value: cfg.channels.length ? cfg.channels.map((id) => `<#${id}> ${cfg.langs[id] === "en" ? "🇬🇧" : "🇫🇷"}`).join("\n") : t("*aucun salon*", "*no channel*"), inline: true },
          { name: t("💬 Statut", "💬 Status"), value: cfg.statusRole ? `<@&${cfg.statusRole}> · \`${cfg.statusText}\`${hasPresence() ? "" : t("\n⚠️ Active l'intent **Presence** dans le Developer Portal", "\n⚠️ Turn on the **Presence** intent in the Developer Portal")}` : t("*coupé*", "*off*"), inline: true }
        );
      return i.reply({ embeds: [e], flags: ephemeral, allowedMentions: { parse: [] } });
    }
    if (sub === "verifier") {
      const user = i.options.getUser("membre") || i.user;
      await i.deferReply({ flags: ephemeral });
      const member = await Promise.resolve(i.guild.members.fetch(user.id)).catch(() => null);
      if (!member) return i.editReply(no(t("Ce membre n'est pas sur le serveur.", "This member is not on the server.")));
      await freshUser(member, true);
      const pg = member.user.primaryGuild;
      const tagLine = !pg ? t("❌ aucun tag affiché", "❌ no tag shown") : pg.identityGuildId !== i.guild.id ? t(`❌ affiche le tag **${pg.tag || "?"}** d'un **autre serveur**`, `❌ shows the tag **${pg.tag || "?"}** of **another server**`) : pg.identityEnabled === false ? t("❌ tag de ce serveur, mais masqué", "❌ this server's tag, but hidden") : t(`✅ affiche le tag **${pg.tag}** de ce serveur`, `✅ shows this server's tag **${pg.tag}**`);
      const p = i.guild.presences?.cache?.get?.(member.id) || member.presence;
      const st = statusText(p);
      const stLine = !hasPresence() ? t("⚠️ intent Presence coupé", "⚠️ Presence intent off") : !p || p.status === "offline" ? t("⚪ hors ligne (statut invisible)", "⚪ offline (status not visible)") : statusHas(p) ? t(`✅ « ${st.slice(0, 60)} »`, `✅ "${st.slice(0, 60)}"`) : t(`❌ « ${st.slice(0, 60) || "pas de statut"} »`, `❌ "${st.slice(0, 60) || "no status"}"`);
      const changedTag = cfg.tagRole ? await syncTag(member, false, false) : false;
      const changedSt = cfg.statusRole && p ? await syncStatus({ ...p, activities: p.activities, status: p.status, member }) : false;
      const e = embed(0x7c4dff)
        .setTitle(t(`🔍  ${member.displayName || user.username}`, `🔍  ${member.displayName || user.username}`))
        .addFields(
          { name: t("🏷️ Tag du serveur", "🏷️ Server tag"), value: `${tagLine}\n${cfg.tagRole ? (member.roles.cache.has(cfg.tagRole) ? t(`a le rôle <@&${cfg.tagRole}>`, `has <@&${cfg.tagRole}>`) : t(`n'a pas <@&${cfg.tagRole}>`, `does not have <@&${cfg.tagRole}>`)) : t("rôle coupé", "role off")}${changedTag ? t(" *(mis à jour)*", " *(updated)*") : ""}` },
          { name: t("💬 Statut", "💬 Status"), value: `${stLine}\n${cfg.statusRole ? (member.roles.cache.has(cfg.statusRole) ? t(`a le rôle <@&${cfg.statusRole}>`, `has <@&${cfg.statusRole}>`) : t(`n'a pas <@&${cfg.statusRole}>`, `does not have <@&${cfg.statusRole}>`)) : t("rôle coupé", "role off")}${changedSt ? t(" *(mis à jour)*", " *(updated)*") : ""}` }
        );
      return i.editReply({ embeds: [e], allowedMentions: { parse: [] } });
    }
    if (sub === "salon") {
      const one = i.options.getChannel("salon"), two = i.options.getChannel("salon2");
      cfg.channels = [...new Set([one, two].filter(Boolean).map((c) => c.id))];
      cfg.langs = {};
      if (one) cfg.langs[one.id] = i.options.getString("langue") || "fr";
      if (two && two.id !== one?.id) cfg.langs[two.id] = i.options.getString("langue2") || "fr";
      save();
      return reply(i, ok(cfg.channels.length ? t(`Les remerciements seront postés dans ${cfg.channels.map((id) => `<#${id}> (${cfg.langs[id] === "en" ? "🇬🇧 anglais" : "🇫🇷 français"})`).join(" et ")}.`, `Thank-yous will be posted in ${cfg.channels.map((id) => `<#${id}>`).join(" and ")}.`) : t("Plus de message de remerciement.", "No more thank-you messages.")));
    }
    if (sub === "couper") {
      const which = i.options.getString("type");
      if (which === "tag") cfg.tagRole = "";
      else cfg.statusRole = "";
      save();
      return reply(i, ok(t("Coupé. Le rôle n'est plus donné ni retiré (ceux qui l'ont le gardent).", "Off. The role is no longer given or taken (people who have it keep it).")));
    }
    await i.deferReply({ flags: ephemeral });
    let role = i.options.getRole("role");
    try {
      if (!role) role = sub === "tag" ? await makeRole(i.guild, "🏷️ Tag Azari", 0xb388ff) : await makeRole(i.guild, `💜 ${String(i.options.getString("texte") || cfg.statusText || "/azari").slice(0, 40)}`, 0xff4fd8);
    } catch {
      return i.editReply(no(t("Je n'ai pas pu créer le rôle : il me faut la permission **Gérer les rôles**.", "I could not create the role: I need the **Manage Roles** permission.")));
    }
    const me = i.guild.members?.me;
    if (role.managed || (me?.roles?.highest && me.roles.highest.comparePositionTo(role) <= 0)) return i.editReply(no(t(`Je ne peux pas donner ${role} : mets mon rôle **au-dessus** de lui dans Paramètres du serveur → Rôles.`, `I cannot give ${role}: put my role **above** it in Server settings → Roles.`)));
    let extra = "";
    if (sub === "tag") {
      cfg.tagRole = role.id;
      extra = t("\nQuand quelqu'un affiche le **tag du serveur** à côté de son pseudo, il reçoit ce rôle ; s'il l'enlève, le rôle part.", "\nWhen someone shows the **server tag** next to their name they get this role; when they remove it, the role goes.");
    } else {
      cfg.statusRole = role.id;
      const text = String(i.options.getString("texte") || "").trim();
      if (text) cfg.statusText = text.slice(0, 60);
      extra = t(`\nQuand quelqu'un met **${cfg.statusText}** dans son statut, il reçoit ce rôle ; s'il l'enlève, le rôle part.`, `\nWhen someone puts **${cfg.statusText}** in their status they get this role; when they remove it, the role goes.`);
      if (!hasPresence()) extra += t("\n⚠️ **Il faut activer l'intent Presence** : Developer Portal → ton bot → Bot → *Presence Intent* → ON, puis redémarre le bot.", "\n⚠️ **The Presence intent must be on**: Developer Portal → your bot → Bot → *Presence Intent* → ON, then restart the bot.");
    }
    save();
    const channel = i.options.getChannel("salon");
    if (channel && !cfg.channels.includes(channel.id)) cfg.channels = [...cfg.channels, channel.id].slice(-5);
    const where = cfg.channels.map((id) => `<#${id}>`).join(t(" et ", " and "));
    if (cfg.channels.length) extra += t(`\n💌 Un message de remerciement est posté dans ${where} à chaque nouveau supporter.`, `\n💌 A thank-you message is posted in ${where} for every new supporter.`);
    else extra += t("\n-# Astuce : ajoute l'option `salon` pour remercier chaque nouveau supporter.", "\n-# Tip: add the `salon` option to thank every new supporter.");
    save();
    const counts = await scanSupporters(true, true); // the people who already had it are not thanked again
    return i.editReply({ content: ok(`${role} ${t("est branché.", "is connected.")}${extra}\n-# ${t(`Vérifié maintenant : ${sub === "tag" ? counts?.tag ?? 0 : counts?.status ?? 0} membre(s) le reçoivent. Je revérifie toutes les 10 minutes.`, `Checked now: ${sub === "tag" ? counts?.tag ?? 0 : counts?.status ?? 0} member(s) get it. I check again every 10 minutes.`)}`), allowedMentions: { parse: [] } });
  };

  /* ---------- web dashboard: served by the bot itself, only for the owner (login link from /dashboard) ---------- */
  const http = require("http");
  const crypto = require("crypto");
  const dashLogs = []; // the last lines of the console, shown on the dashboard
  if (!console.__kzHooked) {
    console.__kzHooked = true;
    for (const level of ["log", "warn", "error"]) {
      const orig = console[level].bind(console);
      console[level] = (...args) => {
        try {
          dashLogs.push({ at: Date.now(), level, text: args.map((a) => (typeof a === "string" ? a : a?.message || JSON.stringify(a))).join(" ").slice(0, 500) });
          if (dashLogs.length > 200) dashLogs.shift();
        } catch {
          /* never break the console */
        }
        orig(...args);
      };
    }
  }
  const DASH_PORT = Number(process.env.DASHBOARD_PORT || process.env.PORT || process.env.SERVER_PORT || 0);
  const dashTokens = new Map(); // one-use login link -> { user, exp }
  const dashSessions = new Map(); // cookie -> { user, exp }
  let dashServer = null;
  const dashOwnerOk = (user, guild) => {
    const owners = String(process.env.DASHBOARD_OWNER || "").split(/[\s,]+/).filter(Boolean);
    return owners.length ? owners.includes(user.id) : guild?.ownerId === user.id;
  };
  /* the address in the login link: DASHBOARD_URL, or else the public IP of the host found at start + the port */
  let guessedBase = "";
  const dashBase = () => String(process.env.DASHBOARD_URL || guessedBase || "").replace(/\/+$/, "");
  async function guessBase() {
    if (process.env.DASHBOARD_URL || !DASH_PORT || typeof fetch !== "function") return;
    for (const url of ["https://api.ipify.org", "https://ifconfig.me/ip", "https://icanhazip.com"]) {
      const ip = await fetch(url, { signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.text() : "")).catch(() => "");
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip.trim())) {
        guessedBase = `http://${ip.trim()}:${DASH_PORT}`;
        console.log(`🖥️ Site address: ${guessedBase} (set DASHBOARD_URL in .env if it does not open)`);
        if (process.env.DISCORD_CLIENT_SECRET) console.log(`🖥️ Discord login redirect to add in the Developer Portal: ${guessedBase}/auth/callback`);
        return;
      }
    }
  }
  /* every setting the dashboard may change: the sections and keys of the defaults, with the same types */
  function cleanValue(base, cur, v) {
    if (Array.isArray(base)) return Array.isArray(v) ? v.slice(0, 500).map((x) => (typeof x === "object" && x ? x : String(x).slice(0, 300))) : undefined;
    if (base === null) return v === null || typeof v === "string" ? (v === null ? null : v.slice(0, 6000)) : undefined;
    if (typeof base === "object") {
      if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
      if (!Object.keys(base).length) return Object.fromEntries(Object.entries(v).slice(0, 200).map(([k, x]) => [String(k).slice(0, 60), typeof x === "object" ? x : String(x).slice(0, 300)])); // a free list (index prices, roles…)
      const out = { ...(cur && typeof cur === "object" ? cur : {}) };
      for (const [k, x] of Object.entries(v)) {
        if (!(k in base)) continue;
        const c = cleanValue(base[k], cur?.[k], x);
        if (c !== undefined) out[k] = c;
      }
      return out;
    }
    if (typeof base === "boolean") return Boolean(v);
    if (typeof base === "number") {
      const n = Number(v);
      return Number.isFinite(n) ? n : undefined;
    }
    if (typeof base === "string") return String(v ?? "").slice(0, 4000);
    return undefined;
  }
  /* the lists and tables edited line by line on the dashboard: each line is checked */
  const ids = (list) => (Array.isArray(list) ? list : []).map((x) => String(x || "").replace(/\D/g, "")).filter(Boolean);
  const isMap = (v) => v && typeof v === "object" && !Array.isArray(v);
  const SHAPES = {
    "levels.rewards": (v) => (Array.isArray(v) ? v.map((x) => ({ level: Math.round(Number(x?.level)), roleId: String(x?.roleId || "").replace(/\D/g, "") })).filter((x) => Number.isFinite(x.level) && x.level >= 1 && x.roleId).sort((a, b) => a.level - b.level).slice(0, 50) : undefined),
    "eco.shop": (v) => (Array.isArray(v) ? v.map((x) => ({ roleId: String(x?.roleId || "").replace(/\D/g, ""), price: Math.max(0, Math.round(Number(x?.price) || 0)) })).filter((x) => x.roleId).slice(0, 25) : undefined),
    "cross.cats": (v) => {
      if (!Array.isArray(v)) return undefined;
      const seen = new Set();
      const out = v.map((x) => ({ id: String(x?.id || "").replace(/[^\w-]/g, "").slice(0, 24), label: String(x?.label || "").trim().slice(0, 80), roles: ids(x?.roles).slice(0, 25) })).filter((x) => x.id && x.label && !seen.has(x.id) && seen.add(x.id)).slice(0, 25);
      return out.length ? out : undefined; // at least one value
    },
    "vouch.excluded": (v) => (Array.isArray(v) ? ids(v).slice(0, 100) : undefined),
    "supporter.langs": (v) => (isMap(v) ? Object.fromEntries(Object.entries(v).map(([k, l]) => [k.replace(/\D/g, ""), l === "en" ? "en" : "fr"]).filter(([k]) => k)) : undefined),
    "index.roles": (v) => (isMap(v) ? Object.fromEntries(Object.entries(v).filter(([k]) => INDEXES.some((x) => x.id === k)).map(([k, r]) => [k, String(r || "").replace(/\D/g, "")]).filter(([, r]) => r)) : undefined),
    "index.prices": (v) => (isMap(v) ? Object.fromEntries(Object.entries(v).filter(([k]) => INDEXES.some((x) => x.id === k)).map(([k, p]) => [k, String(p || "").trim().slice(0, 60)]).filter(([, p]) => p)) : undefined),
  };
  SHAPES["index.cautions"] = SHAPES["index.prices"];
  const hexOr = (c) => (/^#[0-9a-f]{6}$/i.test(String(c || "").trim()) ? String(c).trim().toLowerCase() : "");
  SHAPES["ticketsys.types"] = (v) => {
    if (!Array.isArray(v)) return undefined;
    const seen = new Set();
    return v
      .map((x) => {
        const name = String(x?.name || "").trim().slice(0, 80);
        let id = String(x?.id || "").replace(/[^a-z0-9-]/g, "").slice(0, 24) || name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 20) || "ticket";
        for (let n = 2; seen.has(id); n++) id = `${id.replace(/-\d+$/, "")}-${n}`;
        seen.add(id);
        return {
          id,
          name,
          emoji: String(x?.emoji || "").trim().slice(0, 40) || "🎫",
          description: String(x?.description || "").slice(0, 100),
          message: String(x?.message || "").slice(0, 4000),
          color: hexOr(x?.color),
          categoryId: String(x?.categoryId || "").replace(/\D/g, ""),
          roles: ids(x?.roles).slice(0, 25),
          questions: (Array.isArray(x?.questions) ? x.questions : []).map((q) => ({ label: String(q?.label || "").trim().slice(0, 100), required: q?.required !== false, long: Boolean(q?.long) })).filter((q) => q.label).slice(0, 5),
          prefix: String(x?.prefix || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 20) || "ticket",
          max: Math.max(0, Math.min(10, Math.round(Number(x?.max ?? 1) || 0))),
          ping: x?.ping !== false,
        };
      })
      .filter((x) => x.name)
      .slice(0, 25);
  };
  SHAPES["ticketsys.panel"] = (v) => (isMap(v) ? { title: String(v.title || "").slice(0, 256), description: String(v.description || "").slice(0, 4000), color: hexOr(v.color), image: /^https?:\/\//.test(String(v.image || "")) ? String(v.image).slice(0, 500) : "", style: v.style === "menu" ? "menu" : "buttons" } : undefined);
  SHAPES["ticketsys.seeded"] = () => undefined;
  SHAPES["prefix.char"] = (v) => (typeof v === "string" && /^[^\s/@#<>`*_~|]{0,3}$/.test(v.trim()) ? v.trim() : undefined); // empty = off
  SHAPES["ticketsys.panels"] = () => undefined; // the posted panels are kept by the bot
  SHAPES["pings.off"] = (v) => (Array.isArray(v) ? [...new Set(v.map(String).filter((id) => PINGS.some((p) => p.id === id)))] : undefined);
  SHAPES["pings.roles"] = (v) => (isMap(v) ? Object.fromEntries(Object.entries(v).filter(([k]) => PINGS.some((p) => p.id === k)).map(([k, r]) => [k, String(r || "").replace(/\D/g, "")]).filter(([, r]) => r)) : undefined);
  function cleanSection(section, input) {
    const base = defaults().cfg[section];
    if (!Object.prototype.hasOwnProperty.call(db.cfg, section) || !base || !input || typeof input !== "object") return null;
    const out = {};
    for (const [k, v] of Object.entries(input)) {
      if (!(k in base)) continue;
      const shape = SHAPES[`${section}.${k}`];
      const c = shape ? shape(v) : cleanValue(base[k], db.cfg[section][k], v);
      if (c !== undefined) out[k] = c;
    }
    return out;
  }
  function dashState() {
    const guild = client?.guilds?.cache?.first?.() || null;
    const channels = [...(guild?.channels?.cache?.values?.() || [])].filter((c) => [0, 2, 4, 5, 15].includes(c.type)).sort((a, b) => (a.rawPosition ?? a.position ?? 0) - (b.rawPosition ?? b.position ?? 0)).map((c) => ({ id: c.id, name: c.name, type: c.type, parent: c.parentId || "" }));
    const roles = [...(guild?.roles?.cache?.values?.() || [])].filter((r) => r.id !== guild?.id && !r.managed).sort((a, b) => b.position - a.position).map((r) => ({ id: r.id, name: r.name, color: r.hexColor || "#99aab5" }));
    const vouchCount = Object.values(db.vouches || {}).reduce((n, list) => n + (Array.isArray(list) ? list.length : 0), 0);
    return {
      bot: { tag: client?.user?.tag || "", avatar: client?.user?.displayAvatarURL?.() || "", ping: client?.ws?.ping ?? null, uptime: Math.round(process.uptime()), memory: Math.round(process.memoryUsage().rss / 1048576) },
      guild: guild ? { id: guild.id, name: guild.name, members: guild.memberCount, icon: guild.iconURL?.() || "" } : null,
      stats: { vouches: vouchCount, xpMembers: Object.keys(db.xp || {}).length, scams: Object.keys(db.scams || {}).length, coins: Object.keys(db.coins || {}).length, },
      cfg: db.cfg,
      defaults: defaults().cfg,
      indexes: INDEXES.map((x) => ({ id: x.id, emoji: x.emoji, label: x.label })),
      pings: PINGS.map((p) => ({ id: p.id, emoji: p.emoji, name: p.name, about: p.about })),
      backgrounds: BG_KINDS.map(([id, name]) => ({ id, name, has: hasBackdrop(id) })),
      scams: Object.entries(db.scams || {}).map(([id, s]) => ({ id, name: client?.users?.cache?.get?.(id)?.username || "", ...s })),
      channels,
      roles,
      logs: dashLogs.slice(-120),
    };
  }
  const readBody = (req) =>
    new Promise((resolve) => {
      let data = "";
      req.on("data", (c) => {
        data += c;
        if (data.length > 200_000) req.destroy();
      });
      req.on("end", () => {
        try {
          resolve(JSON.parse(data || "{}"));
        } catch {
          resolve(null);
        }
      });
      req.on("error", () => resolve(null));
    });
  const cookieOf = (req) => Object.fromEntries(String(req.headers.cookie || "").split(";").map((p) => p.trim().split("=")).filter((p) => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join("="))]));
  function sessionOf(req) {
    const sid = cookieOf(req).kz_session;
    const s = sid && dashSessions.get(sid);
    if (!s || s.exp < Date.now()) return null;
    return s;
  }
  const send = (res, code, body, type = "application/json; charset=utf-8", headers = {}) => {
    res.writeHead(code, { "content-type": type, "cache-control": "no-store", "x-frame-options": "DENY", "referrer-policy": "no-referrer", ...headers });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  async function dashRequest(req, res) {
    const url = new URL(req.url, "http://x");
    /* "Se connecter avec Discord": Discord says who you are, only the owner gets in */
    if (req.method === "GET" && url.pathname === "/auth/discord") {
      if (!oauthOn()) return send(res, 302, "", "text/plain", { location: "/admin" });
      const state = crypto.randomBytes(16).toString("hex");
      const q = new URLSearchParams({ client_id: process.env.CLIENT_ID, response_type: "code", scope: "identify", redirect_uri: redirectUri(), state, prompt: "none" });
      return send(res, 302, "", "text/plain", { location: `https://discord.com/oauth2/authorize?${q}`, "set-cookie": `kz_state=${state}; HttpOnly; SameSite=Lax; Path=/; Max-Age=600` });
    }
    if (req.method === "GET" && url.pathname === "/auth/callback") {
      const page = (msg, code = 403) => send(res, code, dashLoginPage(msg), "text/html; charset=utf-8");
      const code = url.searchParams.get("code") || "";
      const state = url.searchParams.get("state") || "";
      if (!oauthOn()) return page(t("La connexion Discord n'est pas configurée.", "Discord login is not set up."));
      if (!code || !state || state !== cookieOf(req).kz_state) return page(t("La connexion a échoué, réessaie.", "Login failed, try again."));
      const token = await fetch("https://discord.com/api/oauth2/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: process.env.CLIENT_ID, client_secret: process.env.DISCORD_CLIENT_SECRET, grant_type: "authorization_code", code, redirect_uri: redirectUri() }), signal: AbortSignal.timeout(10_000) }).then((r) => r.json()).catch(() => null);
      if (!token?.access_token) {
        console.error("⚠️ Dashboard login:", token?.error_description || token?.error || "no answer from Discord", `(redirect: ${redirectUri()})`);
        return page(t("Discord a refusé la connexion. Vérifie le Client Secret et le lien de redirection dans le Developer Portal.", "Discord refused the login. Check the Client Secret and the redirect link in the Developer Portal."));
      }
      const me = await fetch("https://discord.com/api/users/@me", { headers: { authorization: `Bearer ${token.access_token}` }, signal: AbortSignal.timeout(10_000) }).then((r) => r.json()).catch(() => null);
      const guild = client?.guilds?.cache?.first?.();
      if (!me?.id || !dashOwnerOk({ id: me.id }, guild)) return page(t(`Accès refusé${me?.username ? ` pour ${me.username}` : ""} : le dashboard est réservé au propriétaire du serveur.`, `Access denied${me?.username ? ` for ${me.username}` : ""}: the dashboard is only for the server owner.`));
      const sid = crypto.randomBytes(32).toString("hex");
      dashSessions.set(sid, { user: me.id, exp: Date.now() + 7 * 24 * 3600_000 });
      console.log(`🖥️ Dashboard: ${me.username} connecté`);
      return send(res, 302, "", "text/plain", { location: "/admin", "set-cookie": [`kz_session=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${7 * 24 * 3600}`, "kz_state=; Path=/; Max-Age=0"] });
    }
    /* The link from /dashboard. Discord (and phones) open links by themselves to make a preview: so the GET only shows a button,
       and the link is used up when the button is pressed (POST), which a preview never does. */
    if (url.pathname === "/login") {
      const token = req.method === "POST" ? new URLSearchParams(await new Promise((resolve) => { let d = ""; req.on("data", (c) => (d += c).length > 4000 && req.destroy()); req.on("end", () => resolve(d)); req.on("error", () => resolve("")); })).get("t") || "" : url.searchParams.get("t") || "";
      const entry = dashTokens.get(token);
      if (!entry || entry.exp < Date.now()) return send(res, 403, dashLoginPage(t("Ce lien a expiré ou a déjà servi. Refais /dashboard sur Discord.", "This link expired or was already used. Use /dashboard on Discord again.")), "text/html; charset=utf-8");
      if (req.method !== "POST") {
        const safe = token.replace(/[^0-9a-f]/g, "");
        return send(res, 200, `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Azari · Dashboard</title><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d0a1a;color:#eeeaff;font:16px/1.6 system-ui,sans-serif;padding:16px}form{max-width:430px;width:100%;background:#161126;border:1px solid #2a2144;border-radius:18px;padding:28px;text-align:center}img{width:64px;height:64px}h1{font-size:22px;margin:10px 0 18px}button{width:100%;background:#8f63ff;color:#fff;border:0;font:700 16px system-ui,sans-serif;padding:14px;border-radius:12px;cursor:pointer}</style></head><body><form method="post" action="/login"><img src="/img/kz_kazuki.gif" alt=""><h1>Dashboard Azari</h1><input type="hidden" name="t" value="${safe}"><button type="submit">Entrer dans le dashboard</button></form></body></html>`, "text/html; charset=utf-8");
      }
      dashTokens.delete(token);
      const sid = crypto.randomBytes(32).toString("hex");
      dashSessions.set(sid, { user: entry.user, exp: Date.now() + 7 * 24 * 3600_000 });
      return send(res, 303, "", "text/plain", { location: "/admin", "set-cookie": `kz_session=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${7 * 24 * 3600}` });
    }
    const session = sessionOf(req);
    if (req.method === "GET" && (url.pathname === "/admin" || url.pathname === "/admin/")) {
      if (!session) return send(res, 401, dashLoginPage(""), "text/html; charset=utf-8");
      const page = siteFile("admin.html");
      return page ? send(res, 200, page.body.toString("utf8"), page.type) : send(res, 404, dashLoginPage(t("Le fichier site/admin.html est introuvable : envoie le dossier site sur l'hébergeur.", "site/admin.html is missing: upload the site folder to the host.")), "text/html; charset=utf-8");
    }
    if (req.method === "GET" && (url.pathname === "/verify" || url.pathname === "/verify/callback")) return mbRequest(req, res, url);
    if (req.method === "GET" && url.pathname === "/verify/ok") return send(res, 200, mbPage("✅ Vérifié !", "C'est bon : si le serveur saute, tu seras rajouté automatiquement au nouveau. Tu peux fermer cette page.", true), "text/html; charset=utf-8");
    if (req.method === "GET" && url.pathname === "/invite") {
      const link = await serverInvite().catch(() => "");
      return link ? send(res, 302, "", "text/plain", { location: link }) : send(res, 404, t("Pas d'invitation disponible pour le moment.", "No invite available right now."), "text/plain; charset=utf-8");
    }
    if (!url.pathname.startsWith("/api/")) {
      // the public website: the presentation page and its pictures
      if (req.method !== "GET") return send(res, 405, { error: "method" });
      const rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
      if (/^admin\.html$/i.test(rel)) return send(res, 302, "", "text/plain", { location: "/admin" });
      const file = rel === "index.html" || /^img\/[\w.-]+$/.test(rel) ? siteFile(rel) : null; // only the presentation page and its pictures
      if (!file) return send(res, 404, t("Page introuvable.", "Page not found."), "text/plain; charset=utf-8");
      res.writeHead(200, { "content-type": file.type, "cache-control": rel.endsWith(".html") ? "no-cache" : "public, max-age=86400", "x-frame-options": "DENY" });
      return res.end(file.body);
    }
    if (!session) return send(res, 401, { error: t("Connexion expirée : refais /dashboard sur Discord.", "Session expired: use /dashboard on Discord again.") });
    // every change comes from the page itself (a header other sites cannot add)
    if (req.method !== "GET" && req.headers["x-kz"] !== "1") return send(res, 403, { error: "forbidden" });
    if (req.method === "GET" && url.pathname === "/api/state") return send(res, 200, dashState());
    const body = req.method === "POST" ? await readBody(req) : null;
    if (req.method === "POST" && !body) return send(res, 400, { error: t("Données illisibles.", "Unreadable data.") });
    if (url.pathname === "/api/cfg") {
      const clean = cleanSection(String(body.section || ""), body.value);
      if (!clean) return send(res, 400, { error: t("Section inconnue.", "Unknown section.") });
      Object.assign(db.cfg[body.section], clean);
      save(true);
      console.log(`🖥️ Dashboard: ${body.section} changé (${Object.keys(clean).join(", ")})`);
      if (body.section === "vouch") refreshVouchPanel(true).catch(() => {});
      if (body.section === "index") for (const ix of INDEXES) refreshIndexPanels(ix).catch(() => {});
      if (body.section === "pings") refreshPingPanels().catch(() => {});
      if (body.section === "theme") gfx.setTheme(db.cfg.theme);
      if (body.section === "ticketsys") await refreshTkPanels().catch(() => 0);
      return send(res, 200, { ok: true, cfg: db.cfg[body.section] });
    }
    if (url.pathname === "/api/ticketpanel") {
      const channel = client?.channels?.cache?.get?.(String(body.channelId || ""));
      if (!channel?.send) return send(res, 400, { error: t("Choisis un salon textuel.", "Pick a text channel.") });
      if (!TK().types.length) return send(res, 400, { error: t("Crée d'abord au moins un type de ticket.", "Make at least one kind of ticket first.") });
      const m = await postTkPanel(channel);
      return m ? send(res, 200, { ok: true, cfg: db.cfg.ticketsys }) : send(res, 400, { error: t("Je n'ai pas pu poster dans ce salon (permissions ?).", "I could not post in this channel (permissions?).") });
    }
    if (url.pathname === "/api/pings") {
      const guild = client?.guilds?.cache?.first?.();
      if (!guild) return send(res, 400, { error: t("Serveur introuvable.", "Server not found.") });
      if (body.action === "create") {
        const made = await makePingRoles(guild).catch(() => null);
        if (!made) return send(res, 400, { error: t("Je n'ai pas pu créer les rôles : il me faut la permission Gérer les rôles.", "I could not make the roles: I need the Manage Roles permission.") });
        return send(res, 200, { ok: true, made: made.length, roles: db.cfg.pings.roles, state: dashState() });
      }
      if (body.action === "post") {
        const channel = await Promise.resolve(client?.channels?.fetch?.(String(body.channelId || ""))).catch(() => null);
        if (!channel?.send) return send(res, 400, { error: t("Choisis un salon.", "Pick a channel.") });
        if (!Object.keys(db.cfg.pings.roles).length) await makePingRoles(guild).catch(() => null);
        const m = await channel.send(pingPanelBody(guild)).catch((e) => ({ error: e?.message || String(e) }));
        if (m?.error) return send(res, 400, { error: m.error });
        rememberPingPanel(m);
        return send(res, 200, { ok: true });
      }
      return send(res, 400, { error: "action" });
    }
    if (url.pathname === "/api/backdrop") {
      const kind = BG_KINDS.some((x) => x[0] === body.kind) ? body.kind : "";
      if (!kind) return send(res, 400, { error: t("Type de carte inconnu.", "Unknown kind of card.") });
      if (body.remove) removeBackdrop(kind);
      else {
        const m = /^data:image\/png;base64,(.+)$/.exec(String(body.data || ""));
        if (!m) return send(res, 400, { error: t("Image illisible.", "Unreadable picture.") });
        try {
          saveBackdrop(kind, Buffer.from(m[1], "base64"));
        } catch {
          return send(res, 400, { error: t("Image illisible.", "Unreadable picture.") });
        }
      }
      return send(res, 200, { ok: true, has: hasBackdrop(kind) });
    }
    if (url.pathname === "/api/backdrop-preview") {
      const kind = BG_KINDS.some((x) => x[0] === body.kind) ? body.kind : "rank";
      const png = await backdropPreview(kind === "all" ? "rank" : kind).catch(() => null);
      return png ? send(res, 200, { ok: true, image: `data:image/png;base64,${Buffer.from(png).toString("base64")}` }) : send(res, 400, { error: "preview" });
    }
    if (url.pathname === "/api/welcome-bg") {
      const which = body.which === "leave" ? "leave" : "join";
      if (body.remove) {
        db.cfg.welcome[which === "leave" ? "leaveBg" : "bg"] = "";
        save(true);
        return send(res, 200, { ok: true, cfg: db.cfg.welcome });
      }
      const m = /^data:image\/png;base64,(.+)$/.exec(String(body.data || ""));
      if (!m) return send(res, 400, { error: t("Image illisible.", "Unreadable picture.") });
      try {
        saveCardBackground(which, Buffer.from(m[1], "base64"));
      } catch {
        return send(res, 400, { error: t("Image illisible.", "Unreadable picture.") });
      }
      return send(res, 200, { ok: true, cfg: db.cfg.welcome });
    }
    if (url.pathname === "/api/welcome-preview") {
      const guild = client?.guilds?.cache?.first?.();
      const fake = { displayName: t("Nouveau membre", "New member"), user: { username: "membre", displayAvatarURL: () => "" }, guild: { name: guild?.name || "Azari", memberCount: guild?.memberCount || 100 }, displayAvatarURL: () => "" };
      const card = await welcomeCard(fake, false, body.which === "leave" ? "leave" : "join");
      return send(res, 200, { ok: true, image: `data:image/png;base64,${Buffer.from(card.file.attachment).toString("base64")}` });
    }
    if (url.pathname === "/api/send") {
      const channel = await Promise.resolve(client?.channels?.fetch?.(String(body.channelId || ""))).catch(() => null);
      if (!channel?.send) return send(res, 400, { error: t("Salon introuvable.", "Channel not found.") });
      const text = String(body.content || "").slice(0, 2000);
      const title = String(body.title || "").slice(0, 256), desc = String(body.description || "").slice(0, 4000);
      const payload = { content: text || undefined, allowedMentions: { parse: body.ping ? ["everyone", "roles", "users"] : [] } };
      if (title || desc) payload.embeds = [embed(parseInt(String(body.color || "7c4dff").replace("#", ""), 16) || 0x7c4dff).setTitle(title || null).setDescription(desc || null)];
      if (!payload.content && !payload.embeds) return send(res, 400, { error: t("Le message est vide.", "The message is empty.") });
      const m = await channel.send(payload).catch((e) => ({ error: e?.message || String(e) }));
      if (m?.error) return send(res, 400, { error: m.error });
      return send(res, 200, { ok: true });
    }
    if (url.pathname === "/api/scam") {
      const id = String(body.id || "").replace(/\D/g, "");
      if (!id) return send(res, 400, { error: t("ID Discord invalide.", "Invalid Discord ID.") });
      if (body.remove) delete db.scams[id];
      else db.scams[id] = { reason: String(body.reason || "").slice(0, 500), proof: String(body.proof || "").slice(0, 500), by: session.user, at: Date.now() };
      save(true);
      return send(res, 200, { ok: true });
    }
    if (url.pathname === "/api/logout") {
      dashSessions.delete(cookieOf(req).kz_session);
      return send(res, 200, { ok: true }, "application/json", { "set-cookie": "kz_session=; Path=/; Max-Age=0" });
    }
    return send(res, 404, { error: "not found" });
  }
  const oauthOn = () => Boolean(process.env.DISCORD_CLIENT_SECRET && process.env.CLIENT_ID);
  const redirectUri = () => `${dashBase()}/auth/callback`;
  const dashLoginPage = (msg) => `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Azari · Dashboard</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d0a1a;color:#eeeaff;font:16px/1.6 system-ui,sans-serif;padding:16px}*{box-sizing:border-box}div{max-width:430px;width:100%;background:#161126;border:1px solid #2a2144;border-radius:18px;padding:28px;text-align:center}img{width:64px;height:64px}h1{font-size:22px;margin:10px 0 6px}code{background:#0d0a1a;padding:2px 6px;border-radius:6px;color:#ff5cd6;white-space:nowrap}p{color:#a79fc7;margin:10px 0 0;font-size:15px}.e{color:#ff5c7a}a.d{display:flex;align-items:center;justify-content:center;gap:10px;margin-top:18px;background:#5865f2;color:#fff;text-decoration:none;font-weight:700;padding:13px 18px;border-radius:12px}a.d:hover{background:#4752c4}a.b{color:#a79fc7;font-size:14px}</style></head><body><div><img src="/img/kz_kazuki.gif" alt=""><h1>Dashboard Azari</h1>${msg ? `<p class="e">${msg}</p>` : ""}${oauthOn() ? `<a class="d" href="/auth/discord"><svg width="22" height="22" viewBox="0 0 24 24" fill="#fff" aria-hidden="true"><path d="M20.3 4.4A19.8 19.8 0 0 0 15.4 3l-.6 1.3a18.4 18.4 0 0 0-5.6 0L8.6 3a19.7 19.7 0 0 0-4.9 1.5C.6 9.1-.3 13.6.1 18.1a19.9 19.9 0 0 0 6 3l1.3-2.1a12.9 12.9 0 0 1-2-1l.5-.4a14.2 14.2 0 0 0 12.2 0l.5.4c-.6.4-1.3.7-2 1l1.3 2.1a19.8 19.8 0 0 0 6-3c.5-5.2-.9-9.7-3.6-13.7zM8.3 15.3c-1.2 0-2.2-1.1-2.2-2.4s1-2.4 2.2-2.4 2.2 1.1 2.2 2.4-1 2.4-2.2 2.4zm7.4 0c-1.2 0-2.2-1.1-2.2-2.4s1-2.4 2.2-2.4 2.2 1.1 2.2 2.4-1 2.4-2.2 2.4z"/></svg>Se connecter avec Discord</a><p>Réservé au propriétaire du serveur. Tu peux aussi taper <code>/dashboard</code> sur Discord.</p>` : `<p>Réservé au propriétaire du serveur. Tape <code>/dashboard</code> sur Discord et ouvre le lien que le bot t'envoie.</p>`}<p><a class="b" href="/">← Retour au site</a></p></div></body></html>`;
  /* the website lives in the "site" folder next to this file: index.html (presentation), admin.html (dashboard), img/ */
  const SITE_DIR = path.join(__dirname, "site");
  const SITE_TYPES = { ".html": "text/html; charset=utf-8", ".gif": "image/gif", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".svg": "image/svg+xml", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".ico": "image/x-icon", ".json": "application/json" };
  /* the site files are downloaded from GitHub at each start (no upload needed; set SITE_SOURCE=off to keep your own) */
  const SITE_SOURCE = String(process.env.SITE_SOURCE || "https://raw.githubusercontent.com/laytizz123-web/onyxhub-bot/claude/elegant-brahmagupta-axsc9o/site").replace(/\/+$/, "");
  const SITE_FILES = ["index.html", "admin.html", ...["kazuki", "middleman", "vouch", "ltc", "paypal", "trade", "verified", "scam", "og", "ticket", "value", "win", "lose"].map((n) => `img/kz_${n}.gif`)];
  async function syncSite() {
    if (/^(off|no|false|0)$/i.test(SITE_SOURCE) || typeof fetch !== "function") return;
    let got = 0;
    for (const rel of SITE_FILES) {
      try {
        const res = await fetch(`${SITE_SOURCE}/${rel}`, { signal: AbortSignal.timeout(15_000) });
        if (!res.ok) continue;
        const buf = Buffer.from(await res.arrayBuffer());
        if (!buf.length) continue;
        fs.mkdirSync(path.dirname(path.join(SITE_DIR, rel)), { recursive: true });
        fs.writeFileSync(path.join(SITE_DIR, rel), buf);
        got++;
      } catch {
        /* offline: the files already there are kept */
      }
    }
    if (got) console.log(`🖥️ Website files up to date (${got}/${SITE_FILES.length})`);
  }
  function siteFile(rel) {
    const file = path.normalize(path.join(SITE_DIR, rel));
    if (!file.startsWith(SITE_DIR + path.sep) || !SITE_TYPES[path.extname(file).toLowerCase()]) return null; // nothing outside the site folder
    try {
      return { body: fs.readFileSync(file), type: SITE_TYPES[path.extname(file).toLowerCase()] };
    } catch {
      return null;
    }
  }
  /* the "Join the server" button of the website: an invite that never expires, made once by the bot and reused */
  let inviteCode = "";
  async function serverInvite() {
    const guild = client?.guilds?.cache?.first?.();
    if (!guild) return "";
    if (inviteCode) return `https://discord.gg/${inviteCode}`;
    if (guild.vanityURLCode) return `https://discord.gg/${(inviteCode = guild.vanityURLCode)}`;
    const mine = await Promise.resolve(guild.invites?.fetch?.()).catch(() => null);
    const keep = [...(mine?.values?.() || [])].find((v) => v.inviterId === client.user?.id && !v.maxAge && !v.maxUses);
    if (keep) return `https://discord.gg/${(inviteCode = keep.code)}`;
    const channel = (db.cfg.rules.channelId && guild.channels.cache.get(db.cfg.rules.channelId)) || guild.systemChannel || [...guild.channels.cache.values()].find((c) => c.type === 0);
    const made = channel ? await Promise.resolve(channel.createInvite?.({ maxAge: 0, maxUses: 0, unique: false, reason: "site" })).catch(() => null) : null;
    return made?.code ? `https://discord.gg/${(inviteCode = made.code)}` : "";
  }
  function startDashboard() {
    if (dashServer || !DASH_PORT) return;
    dashServer = http.createServer((req, res) => dashRequest(req, res).catch((e) => send(res, 500, { error: e?.message || "error" })));
    dashServer.on("error", (e) => {
      console.error("⚠️ Dashboard:", e?.message || e);
      dashServer = null;
    });
    dashServer.listen(DASH_PORT, "0.0.0.0", () => {
      console.log(`🖥️ Website on port ${DASH_PORT}${dashBase() ? ` (${dashBase()})` : ""}`);
      if (process.env.DASHBOARD_URL && process.env.DISCORD_CLIENT_SECRET) console.log(`🖥️ Discord login redirect to add in the Developer Portal: ${redirectUri()}`);
      guessBase().catch(() => {});
      syncSite().catch(() => {});
    });
  }
  H.dashboard = async (i) => {
    if (!dashOwnerOk(i.user, i.guild)) return reply(i, no(t("Le panneau d'administration est réservé au propriétaire du serveur.", "The dashboard is only for the server owner.")));
    if (!DASH_PORT) return reply(i, no(t("Le panneau n'est pas actif : l'hébergeur ne donne pas de port au bot. Ajoute `DASHBOARD_PORT=` avec le port de ton serveur dans le `.env`, puis redémarre.", "The dashboard is off: the host gives the bot no port. Add `DASHBOARD_PORT=` with your server port in `.env`, then restart.")));
    const token = crypto.randomBytes(24).toString("hex");
    dashTokens.set(token, { user: i.user.id, exp: Date.now() + 10 * 60_000 });
    for (const [k, v] of dashTokens) if (v.exp < Date.now()) dashTokens.delete(k);
    const base = dashBase();
    if (!base) await guessBase().catch(() => {});
    if (!dashBase()) return reply(i, no(t(`Il manque l'adresse du panneau. Dans le \`.env\`, ajoute \`DASHBOARD_URL=http://ADRESSE:${DASH_PORT}\` avec l'adresse IP de ton serveur WispByte (affichée en haut de la console), puis redémarre.`, `The dashboard address is missing. In \`.env\`, add \`DASHBOARD_URL=http://ADDRESS:${DASH_PORT}\` with your WispByte server IP (shown at the top of the console), then restart.`)));
    const site = dashBase();
    return i.reply({ flags: ephemeral, content: t(`🔐 **Ton lien de connexion au site** (valable 10 minutes, une seule fois, ne le partage pas) :\n<${site}/login?t=${token}>\n-# Le site public : ${site}  ·  le panneau : ${site}/admin`, `🔐 **Your login link** (valid 10 minutes, once, do not share it):\n<${site}/login?t=${token}>`) });
  };
  /* ---------- ping roles: the bot makes them and posts a panel to take / drop them ---------- */
  const PINGS = [
    { id: "annonces", emoji: "📢", name: t("Annonces", "Announcements"), about: t("Les annonces importantes du serveur", "The server's important announcements"), color: 0xff5cd6 },
    { id: "giveaways", emoji: "🎉", name: "Giveaways", about: t("Chaque nouveau giveaway", "Every new giveaway"), color: 0xf1c40f },
    { id: "events", emoji: "🎮", name: "Events", about: t("Events, concours et animations", "Events, contests and activities"), color: 0x3498db },
    { id: "trades", emoji: "🤝", name: "Trades", about: t("Les gros trades et les offres", "Big trades and offers"), color: 0x2ecc71 },
    { id: "contenu", emoji: "🎬", name: t("Contenu", "Content"), about: t("Nouvelles vidéos, lives et créations", "New videos, streams and creations"), color: 0x8f63ff },
    { id: "bonsplans", emoji: "💎", name: t("Bons plans", "Deals"), about: t("Bons plans, promos et drops", "Deals, promos and drops"), color: 0x5ad1ff },
    { id: "nouveautes", emoji: "🆕", name: t("Nouveautés", "What's new"), about: t("Les nouveautés et changements du serveur", "The server's news and changes"), color: 0xe67e22 },
    { id: "sondages", emoji: "🗳️", name: t("Sondages", "Polls"), about: t("Les sondages du serveur", "The server's polls"), color: 0x95a5a6 },
    { id: "partenariats", emoji: "🔗", name: t("Partenariats", "Partnerships"), about: t("Les nouveaux partenaires", "New partners"), color: 0x1abc9c },
  ];
  const pingRoleName = (p) => `${p.emoji} Ping ${p.name}`;
  /* makes the ping roles that are missing (an existing role with the same name is reused) */
  async function makePingRoles(guild) {
    const map = db.cfg.pings.roles;
    const made = [];
    for (const p of PINGS) {
      if (db.cfg.pings.off.includes(p.id)) continue; // taken out of the panel: no role needed
      if (map[p.id] && guild.roles.cache.get(map[p.id])) continue;
      const same = [...guild.roles.cache.values()].find((r) => r.name === pingRoleName(p));
      const role = same || (await guild.roles.create({ name: pingRoleName(p), color: p.color, mentionable: true, hoist: false, reason: "/pingroles" }));
      map[p.id] = role.id;
      if (!same) {
        made.push(role);
        db.cfg.pings.made.push(role.id);
      }
    }
    save(true);
    return made;
  }
  function pingPanelBody(guild) {
    const map = db.cfg.pings.roles;
    const list = PINGS.filter((p) => !db.cfg.pings.off.includes(p.id) && map[p.id] && guild.roles.cache.get(map[p.id]));
    const e = embed(0x8f63ff)
      .setTitle(t("🔔  Rôles de notification", "🔔  Notification roles"))
      .setDescription(
        [t("Choisis ce pour quoi tu veux être **mentionné**. Appuie une fois pour **prendre** le rôle, encore une fois pour le **retirer**.", "Pick what you want to be **pinged** for. Press once to **take** the role, again to **drop** it."), "", ...list.map((p) => `${p.emoji} <@&${map[p.id]}> · ${p.about}`)].join("\n")
      )
      .setFooter({ text: t("Tu peux changer quand tu veux", "You can change any time") });
    const buttons = list.map((p) => new ButtonBuilder().setCustomId(`tl:rr:${map[p.id]}`).setLabel(p.name.slice(0, 80)).setEmoji(p.emoji).setStyle(ButtonStyle.Secondary));
    buttons.push(new ButtonBuilder().setCustomId("tl:pgoff").setLabel(t("Tout retirer", "Remove all")).setEmoji("🔕").setStyle(ButtonStyle.Danger));
    const rows = [];
    for (let k = 0; k < buttons.length; k += 5) rows.push(new ActionRowBuilder().addComponents(buttons.slice(k, k + 5)));
    return { embeds: [e], components: rows.slice(0, 5), allowedMentions: { parse: [] } };
  }
  const rememberPingPanel = (message) => {
    if (!message?.id) return;
    db.cfg.pings.panels = [...db.cfg.pings.panels.filter((p) => p.msgId !== message.id), { channelId: message.channelId || message.channel?.id, msgId: message.id }].slice(-10);
    save();
  };
  /* the panels already posted are changed in place when a ping is taken out or put back */
  async function refreshPingPanels() {
    const guild = client?.guilds?.cache?.first?.();
    if (!guild) return 0;
    let n = 0;
    for (const p of [...db.cfg.pings.panels]) {
      const channel = await Promise.resolve(client.channels.fetch(p.channelId)).catch(() => null);
      const message = channel ? await Promise.resolve(channel.messages?.fetch?.(p.msgId)).catch(() => null) : null;
      if (!message) {
        if (channel) db.cfg.pings.panels = db.cfg.pings.panels.filter((x) => x !== p);
        continue;
      }
      if (await message.edit(pingPanelBody(guild)).then(() => true).catch(() => false)) n++;
    }
    save();
    return n;
  }
  async function pingsOff(i) {
    const ids = Object.values(db.cfg.pings.roles).filter((id) => i.member.roles.cache.has(id));
    if (!ids.length) return reply(i, ok(t("Tu n'as aucun rôle de ping.", "You have no ping role.")));
    try {
      await i.member.roles.remove(ids, "ping panel: remove all");
    } catch {
      return reply(i, no(t("Je n'ai pas pu retirer tes rôles (mon rôle est trop bas ?).", "I could not remove your roles (my role too low?).")));
    }
    return reply(i, ok(t(`${ids.length} rôle(s) de ping retiré(s). Tu ne seras plus mentionné.`, `${ids.length} ping role(s) removed. You will not be pinged any more.`)));
  }
  H.pingroles = async (i) => {
    if (need_perm(i, P.ManageRoles)) return;
    const sub = i.options.getSubcommand();
    await i.deferReply({ flags: ephemeral });
    if (sub === "retirer" || sub === "remettre") {
      const id = i.options.getString("ping");
      const p = PINGS.find((x) => x.id === id);
      if (!p) return i.editReply(no(t("Ping inconnu.", "Unknown ping.")));
      const off = new Set(db.cfg.pings.off);
      if (sub === "retirer") off.add(id);
      else off.delete(id);
      db.cfg.pings.off = [...off];
      save(true);
      if (sub === "remettre") await makePingRoles(i.guild).catch(() => null);
      const updated = await refreshPingPanels();
      return i.editReply(ok(sub === "retirer" ? t(`${p.emoji} **${p.name}** est retiré du panel (le rôle est gardé).${updated ? ` ${updated} panel(s) mis à jour.` : ""}`, `${p.emoji} **${p.name}** is taken out of the panel (the role is kept).${updated ? ` ${updated} panel(s) updated.` : ""}`) : t(`${p.emoji} **${p.name}** est de nouveau dans le panel.${updated ? ` ${updated} panel(s) mis à jour.` : ""}`, `${p.emoji} **${p.name}** is back in the panel.${updated ? ` ${updated} panel(s) updated.` : ""}`)));
    }
    if (sub === "voir") {
      const lines = PINGS.map((p) => `${db.cfg.pings.off.includes(p.id) ? "❌" : "✅"} ${p.emoji} **${p.name}** ${db.cfg.pings.roles[p.id] ? `· <@&${db.cfg.pings.roles[p.id]}>` : t("· *pas de rôle*", "· *no role*")}`);
      return i.editReply({ content: `${t("**Rôles de ping** (✅ dans le panel, ❌ retiré)", "**Ping roles** (✅ in the panel, ❌ taken out)")}\n${lines.join("\n")}`, allowedMentions: { parse: [] } });
    }
    if (sub === "supprimer") {
      let n = 0;
      for (const [k, id] of Object.entries(db.cfg.pings.roles)) {
        const role = i.guild.roles.cache.get(id);
        // only the roles the bot created; a role that was already there is left alone
        if (role && db.cfg.pings.made.includes(id)) {
          try {
            await role.delete("/pingroles supprimer");
            n++;
          } catch {
            /* above the bot, or already gone */
          }
        }
        delete db.cfg.pings.roles[k];
      }
      db.cfg.pings.made = [];
      save(true);
      return i.editReply(ok(t(`${n} rôle(s) de ping supprimé(s).`, `${n} ping role(s) deleted.`)));
    }
    let made;
    try {
      made = await makePingRoles(i.guild);
    } catch {
      return i.editReply(no(t("Je n'ai pas pu créer les rôles : il me faut la permission **Gérer les rôles**.", "I could not make the roles: I need the **Manage Roles** permission.")));
    }
    const all = PINGS.map((p) => `${p.emoji} <@&${db.cfg.pings.roles[p.id]}>`).join("  ");
    if (sub === "roles") return i.editReply({ content: ok(t(`Rôles de ping prêts (${made.length} créé(s)) :\n${all}`, `Ping roles ready (${made.length} made):\n${all}`)), allowedMentions: { parse: [] } });
    const channel = i.options.getChannel("salon") || i.channel;
    const message = await Promise.resolve(channel?.send?.(pingPanelBody(i.guild))).catch(() => null);
    if (!message) return i.editReply(no(t("Je n'ai pas pu poster le panel dans ce salon (permissions ?).", "I could not post the panel in this channel (permissions?).")));
    rememberPingPanel(message);
    return i.editReply({ content: ok(t(`Panel posté dans ${channel}. ${made.length ? `${made.length} rôle(s) créé(s) : ` : "Rôles : "}${all}\n-# Pour mentionner : tape @ puis le nom du rôle, par exemple @📢 Ping Annonces.`, `Panel posted in ${channel}. ${made.length ? `${made.length} role(s) made: ` : "Roles: "}${all}`)), allowedMentions: { parse: [] } });
  };

  /* ---------- /salons: save the whole server layout, delete every channel, and put everything back (here or on a new server) ---------- */
  const BACKUP_FILE = path.join(process.env.DATA_DIR || __dirname, "backup.json");
  const readBackup = () => {
    try {
      return JSON.parse(fs.readFileSync(BACKUP_FILE, "utf8"));
    } catch {
      return null;
    }
  };
  /* roles, categories and channels with their permissions (the tickets are left out) */
  function snapshotGuild(guild) {
    const roles = [...guild.roles.cache.values()]
      .filter((r) => !r.managed)
      .sort((a, b) => a.position - b.position)
      .map((r) => ({ id: r.id, name: r.name, position: r.position, color: r.color, hoist: r.hoist, mentionable: r.mentionable, permissions: String(r.permissions?.bitfield ?? "0"), everyone: r.id === guild.id }));
    const over = (c) => [...(c.permissionOverwrites?.cache?.values?.() || [])].map((o) => ({ id: o.id, type: o.type, allow: String(o.allow?.bitfield ?? "0"), deny: String(o.deny?.bitfield ?? "0") }));
    const channels = [...guild.channels.cache.values()]
      .filter((c) => [0, 2, 4, 5, 13, 15].includes(c.type) && !isTicket(c))
      .sort((a, b) => (a.type === 4 ? 0 : 1) - (b.type === 4 ? 0 : 1) || (a.rawPosition ?? a.position ?? 0) - (b.rawPosition ?? b.position ?? 0))
      .map((c) => ({ id: c.id, name: c.name, type: c.type, parent: c.parentId || "", position: c.rawPosition ?? c.position ?? 0, topic: c.topic || "", nsfw: Boolean(c.nsfw), slowmode: c.rateLimitPerUser || 0, bitrate: c.bitrate || undefined, userLimit: c.userLimit || undefined, overwrites: over(c) }));
    // who has which role, to give them back
    const keep = new Set(roles.filter((r) => !r.everyone).map((r) => r.id));
    const members = {};
    for (const m of guild.members?.cache?.values?.() || []) {
      if (m.user?.bot) continue;
      const ids = [...(m.roles?.cache?.keys?.() || [])].filter((id) => keep.has(id));
      if (ids.length) members[m.id] = ids;
    }
    return { guildId: guild.id, guildName: guild.name, savedAt: Date.now(), roles, channels, members };
  }
  /* a new save never wipes what the last one had: after the channels are gone, the roles can still be saved (and the other way round) */
  async function saveBackup(guild) {
    await Promise.resolve(guild.members?.fetch?.()).catch(() => null);
    const snap = snapshotGuild(guild);
    const prev = readBackup();
    if (prev && prev.guildId === guild.id) {
      // what was saved before and is gone now (deleted with /salons enlever) is kept in the save
      const have = new Set(snap.channels.map((c) => c.id));
      const gone = (prev.channels || []).filter((c) => !have.has(c.id));
      snap.channels = [...gone.filter((c) => c.type === 4), ...snap.channels.filter((c) => c.type === 4), ...gone.filter((c) => c.type !== 4), ...snap.channels.filter((c) => c.type !== 4)];
      const haveRoles = new Set(snap.roles.map((r) => r.id));
      snap.roles = [...(prev.roles || []).filter((r) => !haveRoles.has(r.id)), ...snap.roles].sort((a, b) => (a.everyone ? -1 : b.everyone ? 1 : (a.position ?? 0) - (b.position ?? 0)));
      for (const [id, list] of Object.entries(prev.members || {})) snap.members[id] = [...new Set([...list, ...(snap.members[id] || [])])];
    }
    fs.writeFileSync(BACKUP_FILE, JSON.stringify(snap, null, 1));
    return snap;
  }
  /* every role the bot is allowed to delete (not @everyone, not a bot's role, below the bot's own role) */
  async function wipeRoles(guild) {
    const me = guild.members?.me;
    let done = 0, failed = 0;
    for (const r of [...guild.roles.cache.values()]) {
      if (r.id === guild.id || r.managed) continue;
      if (me?.roles?.highest && me.roles.highest.comparePositionTo(r) <= 0) {
        failed++;
        continue;
      }
      try {
        await r.delete("/salons enlever-roles");
        done++;
      } catch {
        failed++;
      }
    }
    return { done, failed };
  }
  async function wipeChannels(guild, keepId = "") {
    let done = 0, failed = 0;
    // channels first, categories last
    const list = [...guild.channels.cache.values()].filter((c) => c.id !== keepId && c.deletable !== false).sort((a, b) => (a.type === 4 ? 1 : 0) - (b.type === 4 ? 1 : 0));
    for (const c of list) {
      try {
        await c.delete("/salons enlever");
        done++;
      } catch {
        failed++; // community channels (rules, updates) cannot be deleted
      }
    }
    return { done, failed };
  }
  /* puts everything back. On another server the roles are found by name or made, and every id in the bot's settings is changed to the new one */
  async function restoreGuild(guild, snap) {
    const idMap = new Map([[snap.guildId, guild.id]]);
    let rolesMade = 0, made = 0, failed = 0;
    for (const r of [...snap.roles].reverse()) {
      if (r.everyone) continue;
      const same = guild.roles.cache.get(r.id) || [...guild.roles.cache.values()].find((x) => x.name === r.name && !x.managed);
      if (same) {
        idMap.set(r.id, same.id);
        continue;
      }
      const role = await guild.roles.create({ name: r.name, color: r.color, hoist: r.hoist, mentionable: r.mentionable, permissions: BigInt(r.permissions || "0"), reason: "/salons remettre" }).catch(() => null);
      if (role) {
        idMap.set(r.id, role.id);
        rolesMade++;
      }
    }
    // the same name in the same place counts as already there (an announcement channel may have come back as a text channel)
    const kindOf = (type) => (type === 4 ? "cat" : [2, 13].includes(type) ? "voice" : "text");
    const existing = new Map([...guild.channels.cache.values()].map((c) => [`${kindOf(c.type)}:${c.name}:${c.parentId || ""}`, c]));
    const overwrites = (list) =>
      (list || [])
        .map((o) => ({ id: idMap.get(o.id) || (o.type === 1 ? o.id : null), type: o.type, allow: BigInt(o.allow || "0"), deny: BigInt(o.deny || "0") }))
        .filter((o) => o.id && (o.type !== 1 || guild.members.cache.has(o.id)));
    for (const c of snap.channels) {
      const parent = c.parent ? idMap.get(c.parent) || "" : "";
      const already = existing.get(`${kindOf(c.type)}:${c.name}:${parent}`);
      if (already) {
        idMap.set(c.id, already.id);
        continue;
      }
      const base = { name: c.name, parent: parent || undefined, permissionOverwrites: overwrites(c.overwrites), reason: "/salons remettre" };
      const extra = c.type === 2 || c.type === 13 ? { bitrate: Math.min(c.bitrate || 64000, 96000), userLimit: c.userLimit || 0 } : c.type === 4 ? {} : { topic: c.topic || undefined, nsfw: c.nsfw, rateLimitPerUser: c.slowmode || 0 };
      let channel = await guild.channels.create({ ...base, ...extra, type: c.type }).catch(() => null);
      // announcement, forum and stage channels need a community server: they come back as text / voice channels
      if (!channel && [5, 15].includes(c.type)) channel = await guild.channels.create({ ...base, topic: c.topic || undefined, type: 0 }).catch(() => null);
      if (!channel && c.type === 13) channel = await guild.channels.create({ ...base, type: 2 }).catch(() => null);
      if (channel) {
        idMap.set(c.id, channel.id);
        made++;
      } else failed++;
    }
    // everyone gets their roles back
    let given = 0;
    await Promise.resolve(guild.members?.fetch?.()).catch(() => null);
    for (const [userId, roleIds] of Object.entries(snap.members || {})) {
      const member = guild.members?.cache?.get?.(userId);
      if (!member) continue;
      const missing = roleIds.map((id) => idMap.get(id)).filter((id) => id && guild.roles.cache.get(id) && !member.roles.cache.has(id));
      if (!missing.length) continue;
      if (await member.roles.add(missing, "/salons remettre").then(() => true).catch(() => false)) given++;
    }
    // the bot's own settings point to the new channels and roles
    let changed = 0;
    const swap = (v) => {
      if (typeof v === "string" && idMap.has(v) && idMap.get(v) !== v) {
        changed++;
        return idMap.get(v);
      }
      if (Array.isArray(v)) return v.map(swap);
      if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [idMap.has(k) && idMap.get(k) !== k ? idMap.get(k) : k, swap(x)]));
      return v;
    };
    db.cfg = swap(db.cfg);
    save(true);
    return { rolesMade, made, failed, changed, given };
  }
  const salonsConfirm = new Map(); // user -> { action, exp }
  H.salons = async (i) => {
    if (!dashOwnerOk(i.user, i.guild) && i.guild.ownerId !== i.user.id) return reply(i, no(t("Réservé au propriétaire du serveur.", "Only for the server owner.")));
    const sub = i.options.getSubcommand();
    if (sub === "sauvegarder") {
      await i.deferReply({ flags: ephemeral });
      const snap = await saveBackup(i.guild);
      return i.editReply(ok(t(`Sauvegarde faite : **${snap.channels.length}** salons et catégories, **${snap.roles.length}** rôles, les rôles de **${Object.keys(snap.members || {}).length}** membres. Elle est dans \`backup.json\`.`, `Backup done: **${snap.channels.length}** channels and categories, **${snap.roles.length}** roles. It is in \`backup.json\`.`)));
    }
    if (sub === "voir") {
      const snap = readBackup();
      if (!snap) return reply(i, no(t("Aucune sauvegarde. Fais `/salons sauvegarder`.", "No backup. Use `/salons sauvegarder`.")));
      const cats = snap.channels.filter((c) => c.type === 4);
      const lines = cats.slice(0, 20).map((cat) => `📁 **${cat.name}** · ${snap.channels.filter((c) => c.parent === cat.id).map((c) => `${c.type === 2 ? "🔊" : "#"}${c.name}`).join(", ").slice(0, 300) || "—"}`);
      return i.reply({ flags: ephemeral, embeds: [embed(0x7c4dff).setTitle(t(`💾  Sauvegarde de ${snap.guildName}`, `💾  Backup of ${snap.guildName}`)).setDescription(`${t("Faite", "Made")} <t:${Math.floor(snap.savedAt / 1000)}:R> · ${snap.channels.length} ${t("salons", "channels")} · ${snap.roles.length} ${t("rôles", "roles")}\n\n${lines.join("\n")}`.slice(0, 4000))] });
    }
    // enlever / remettre: a confirmation button first
    const snap = sub === "remettre" ? readBackup() : null;
    if (sub === "remettre" && !snap) return reply(i, no(t("Aucune sauvegarde à remettre. Sur l'ancien serveur, fais d'abord `/salons sauvegarder` (ou `/salons enlever`, qui sauvegarde avant).", "No backup to restore. On the old server, first use `/salons sauvegarder` (or `/salons enlever`, which saves first).")));
    salonsConfirm.set(i.user.id, { action: sub, exp: Date.now() + 60_000 });
    const text =
      sub === "enlever-roles"
        ? t(`⚠️ **Tous les rôles de ${i.guild.name} vont être supprimés** (sauf @everyone, les rôles des bots, et ceux au-dessus du rôle du bot). Une sauvegarde est faite juste avant, avec qui avait quel rôle : \`/salons remettre\` recrée les rôles et les redonne à chacun.`, `⚠️ **Every role of ${i.guild.name} will be deleted** (except @everyone, bot roles and roles above the bot). A backup is made just before, with who had which role: \`/salons remettre\` makes the roles again and gives them back.`)
        : sub === "enlever"
        ? t(`⚠️ **Tous les salons et catégories de ${i.guild.name} vont être supprimés** (${i.guild.channels.cache.size}). Une sauvegarde est faite juste avant, pour pouvoir tout remettre avec \`/salons remettre\`.\nLes messages des salons, eux, ne peuvent pas être sauvegardés : ils seront perdus.`, `⚠️ **Every channel and category of ${i.guild.name} will be deleted** (${i.guild.channels.cache.size}). A backup is made just before, to put everything back with \`/salons remettre\`.\nThe messages cannot be saved: they will be lost.`)
        : t(`♻️ **${snap.channels.length} salons et catégories** et les rôles qui manquent de la sauvegarde de **${snap.guildName}** vont être créés ici. Les salons qui existent déjà avec le même nom sont gardés.`, `♻️ **${snap.channels.length} channels and categories** and the missing roles from the backup of **${snap.guildName}** will be made here. Channels that already exist with the same name are kept.`);
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`tl:salons:${sub}`).setLabel(sub === "enlever" ? t("Oui, tout supprimer", "Yes, delete everything") : sub === "enlever-roles" ? t("Oui, supprimer les rôles", "Yes, delete the roles") : t("Oui, tout remettre", "Yes, put everything back")).setStyle(sub === "remettre" ? ButtonStyle.Success : ButtonStyle.Danger),
      new ButtonBuilder().setCustomId("tl:salons:non").setLabel(t("Annuler", "Cancel")).setStyle(ButtonStyle.Secondary)
    );
    return i.reply({ flags: ephemeral, content: text, components: [row] });
  };
  async function salonsButton(i, action) {
    const pending = salonsConfirm.get(i.user.id);
    salonsConfirm.delete(i.user.id);
    if (action === "non") return i.update({ content: t("Annulé, rien n'a changé.", "Cancelled, nothing changed."), components: [] });
    if (!pending || pending.action !== action || pending.exp < Date.now()) return i.update({ content: no(t("Cette confirmation a expiré. Refais la commande.", "This confirmation expired. Use the command again.")), components: [] });
    if (action === "enlever-roles") {
      await i.update({ content: t("💾 Sauvegarde des rôles… puis suppression. Le résultat t'est envoyé en message privé.", "💾 Saving the roles… then deleting. The result is sent to you in a private message."), components: [] });
      const snap = await saveBackup(i.guild);
      const r = await wipeRoles(i.guild);
      console.log(`🗑️ /salons enlever-roles: ${r.done} deleted, ${r.failed} kept`);
      const msg = t(`✅ **${i.guild.name}** : ${r.done} rôle(s) supprimé(s)${r.failed ? `, ${r.failed} gardé(s) (au-dessus du rôle du bot)` : ""}. Sauvegarde : ${snap.roles.length} rôles, les rôles de ${Object.keys(snap.members || {}).length} membres.\nPour tout remettre : \`/salons remettre\`.`, `✅ **${i.guild.name}**: ${r.done} role(s) deleted${r.failed ? `, ${r.failed} kept (above the bot)` : ""}.\nTo put everything back: \`/salons remettre\`.`);
      await i.editReply({ content: msg }).catch(() => i.user.send(msg).catch(() => {}));
      return;
    }
    if (action === "enlever") {
      const snap = await saveBackup(i.guild);
      await i.update({ content: t(`💾 Sauvegarde faite (${snap.channels.length} salons, ${snap.roles.length} rôles). 🗑️ Suppression en cours… Le résultat t'est envoyé en message privé.`, `💾 Backup done (${snap.channels.length} channels, ${snap.roles.length} roles). 🗑️ Deleting… The result is sent to you in a private message.`), components: [] });
      const r = await wipeChannels(i.guild);
      await i.user.send(t(`✅ **${i.guild.name}** : ${r.done} salon(s) supprimé(s)${r.failed ? `, ${r.failed} impossible(s) à supprimer (salons obligatoires de la communauté)` : ""}.\nPour tout remettre : \`/salons remettre\` (crée d'abord un salon pour taper la commande).`, `✅ **${i.guild.name}**: ${r.done} channel(s) deleted${r.failed ? `, ${r.failed} could not be deleted (community channels)` : ""}.\nTo put everything back: \`/salons remettre\` (make a channel first to type the command).`)).catch(() => {});
      console.log(`🗑️ /salons enlever: ${r.done} deleted, ${r.failed} failed`);
      return;
    }
    const snap = readBackup();
    if (!snap) return i.update({ content: no(t("La sauvegarde a disparu.", "The backup is gone.")), components: [] });
    await i.update({ content: t("♻️ Remise en place en cours… ça peut prendre une minute.", "♻️ Putting everything back… this can take a minute."), components: [] });
    const r = await restoreGuild(i.guild, snap);
    console.log(`♻️ /salons remettre: ${r.made} channels, ${r.rolesMade} roles, ${r.failed} failed, ${r.changed} settings updated`);
    const msg = t(`✅ Remis en place : **${r.made}** salon(s) et catégorie(s), **${r.rolesMade}** rôle(s) créé(s)${r.failed ? `, ${r.failed} impossible(s)` : ""}, rôles redonnés à **${r.given}** membre(s). ${r.changed} réglage(s) du bot mis à jour vers les nouveaux salons et rôles.\n-# Pense à reposter les panels (/panel, /pingroles panel, /valueadmin panel…).`, `✅ Put back: **${r.made}** channel(s) and categor(ies), **${r.rolesMade}** role(s) made${r.failed ? `, ${r.failed} failed` : ""}. ${r.changed} bot setting(s) moved to the new channels and roles.`);
    await i.editReply({ content: msg }).catch(() => i.user.send(msg).catch(() => {}));
  }

  /* ---------- /fonds: the server's own background pictures for every card the bot draws ---------- */
  const BG_KINDS = [
    ["all", t("🌐 Toutes les images (par défaut)", "🌐 Every picture (default)")],
    ["welcome", t("👋 Bienvenue", "👋 Welcome")],
    ["leave", t("🚪 Au revoir", "🚪 Goodbye")],
    ["xp", t("⭐ Paliers d'XP", "⭐ XP steps")],
    ["levelup", t("🎉 Niveau supérieur", "🎉 Level up")],
    ["rank", t("🏅 Carte de niveau (/rank)", "🏅 Rank card (/rank)")],
    ["leaderboard", t("🏆 Classement XP", "🏆 XP leaderboard")],
    ["quiz", t("❓ Quiz", "❓ Quiz")],
    ["giveaway", t("🎁 Giveaways", "🎁 Giveaways")],
    ["banner", t("🖼️ Bannières des panels", "🖼️ Panel banners")],
    ["fun", t("🎲 Jeux (pièce, dé, 8ball)", "🎲 Games (coin, dice, 8ball)")],
  ];
  const bgFile = (kind) => path.join(process.env.DATA_DIR || __dirname, `bg-${kind}.png`);
  /* at start: the saved pictures go back into the drawing engine */
  function loadBackdrops() {
    for (const [kind] of BG_KINDS) {
      if (kind === "welcome" || kind === "leave") continue;
      const name = db.cfg.backgrounds[kind];
      if (!name) {
        gfx.setBackdrop(kind, null);
        continue;
      }
      try {
        gfx.setBackdrop(kind, gfx.decodePng(fs.readFileSync(bgFile(kind))));
      } catch {
        gfx.setBackdrop(kind, null);
      }
    }
  }
  /* a picture (PNG bytes) becomes the background of a kind of card (kept at most 1280 px wide) */
  function saveBackdrop(kind, png) {
    if (kind === "welcome" || kind === "leave") return saveCardBackground(kind === "leave" ? "leave" : "join", png);
    const img = gfx.decodePng(png);
    if (!img || !img.w || img.w * img.h > 25_000_000) throw new Error("bad picture");
    const scale = Math.min(1, 1280 / Math.max(img.w, img.h));
    fs.writeFileSync(bgFile(kind), gfx.coverPng(img, Math.max(1, Math.round(img.w * scale)), Math.max(1, Math.round(img.h * scale))));
    db.cfg.backgrounds[kind] = `bg-${kind}.png`;
    save(true);
    loadBackdrops();
    return true;
  }
  function removeBackdrop(kind) {
    if (kind === "welcome") db.cfg.welcome.bg = "";
    else if (kind === "leave") db.cfg.welcome.leaveBg = "";
    else db.cfg.backgrounds[kind] = "";
    save(true);
    loadBackdrops();
  }
  const hasBackdrop = (kind) => (kind === "welcome" ? Boolean(db.cfg.welcome.bg) : kind === "leave" ? Boolean(db.cfg.welcome.leaveBg) : Boolean(db.cfg.backgrounds[kind]));
  /* how a kind of card looks now, with example values */
  async function backdropPreview(kind, member = null) {
    const name = member?.displayName || member?.user?.username || t("Membre", "Member");
    const label = cardLabel();
    const avatar = member ? await loadAvatar(member).catch(() => null) : null;
    if (kind === "welcome" || kind === "leave") {
      const fake = member || { displayName: name, user: { username: name, displayAvatarURL: () => "" }, guild: { name: "Azari", memberCount: 123 } };
      return (await welcomeCard(fake, false, kind === "leave" ? "leave" : "join")).file.attachment;
    }
    if (kind === "xp") return gfx.xpStep({ name, xp: 1500, total: 1500, gained: 25, level: 7, into: 60, need: 200, rank: 3, next: 1600, avatar, label: { step: t("NOUVEAU PALIER", "NEW STEP"), level: t("NIVEAU", "LEVEL"), rank: t("RANG", "RANK"), next: t("Prochain palier :", "Next step:") } });
    if (kind === "levelup") return gfx.levelUp({ name, level: 10, from: 9, avatar, label });
    if (kind === "leaderboard") return gfx.leaderboard([1, 2, 3].map((k) => ({ name: `${name} ${k}`, level: 12 - k * 2, into: 50, need: 200, xp: 4000 - k * 900, avatar: null })), label);
    if (kind === "quiz") return gfx.quizCard(["7 × 8 = ?"], "QUIZ");
    if (kind === "giveaway") return gfx.giveawayEnd({ prize: "Nitro", winners: [{ name, avatar }], count: 42, label: gwWord() });
    if (kind === "banner") return gfx.banner("AZARI", t("PANEL", "PANEL"), "#2a1a5e", "#7c4dff");
    if (kind === "fun") return gfx.coin("A", t("F", "H"), t("FACE", "HEADS"));
    return gfx.rank({ name, level: 7, into: 60, need: 200, rank: 3, xp: 1500, label, avatar });
  }
  /* a colour typed in a command: "#abc123", "abc123", or "défaut" to go back; null when it is not a colour */
  const colourOf = (v) => {
    const c = String(v ?? "").trim().toLowerCase();
    if (["", "défaut", "defaut", "aucune", "aucun", "none", "default", "-"].includes(c)) return "";
    return /^#?[0-9a-f]{6}$/i.test(c) ? `#${c.replace("#", "")}` : null;
  };
  H.theme = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    const th = db.cfg.theme;
    for (const [opt, key] of [["couleur", "color"], ["couleur2", "color2"], ["couleur_titre", "titleColor"], ["couleur_texte", "textColor"]]) {
      const v = i.options.getString(opt);
      if (v === null) continue;
      const c = colourOf(v);
      if (c === null) return reply(i, no(t(`Couleur invalide pour \`${opt}\` : mets un code comme \`#8f63ff\`, ou \`défaut\`.`, `Invalid colour for \`${opt}\`: use a code like \`#8f63ff\`, or \`défaut\`.`)));
      th[key] = c;
    }
    for (const [opt, key] of [["confettis", "confetti"], ["etoiles", "sparkles"]]) {
      const v = i.options.getBoolean(opt);
      if (v !== null) th[key] = v;
    }
    if (i.options.getBoolean("reset")) Object.assign(th, { ...defaults().cfg.theme });
    save(true);
    gfx.setTheme(th);
    await i.deferReply({ flags: ephemeral });
    const yes = (v) => (v !== false ? t("oui", "yes") : t("non", "no"));
    const summary = t(`Thème enregistré pour **toutes les images** : couleurs **${th.color || "d'origine"}**${th.color ? ` / **${th.color2 || th.color}**` : ""} · titres **${th.titleColor || "auto"}** · texte **${th.textColor || "blanc"}** · confettis **${yes(th.confetti)}** · étoiles **${yes(th.sparkles)}**\n-# La carte de bienvenue garde ses propres couleurs si tu en as mis avec \`/welcome style\`.`, `Theme saved for **every picture**: colours **${th.color || "original"}** · titles **${th.titleColor || "auto"}** · text **${th.textColor || "white"}** · confetti **${yes(th.confetti)}** · sparkles **${yes(th.sparkles)}**`);
    const files = [];
    for (const k of ["levelup", "rank"]) {
      const png = await backdropPreview(k, i.member).catch(() => null);
      if (png) files.push(new AttachmentBuilder(png, { name: `${k}.png` }));
    }
    return i.editReply({ content: ok(summary), files });
  };
  H.fonds = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    const sub = i.options.getSubcommand();
    if (sub === "voir") {
      const lines = BG_KINDS.map(([k, n]) => `${hasBackdrop(k) ? "🖼️" : "▫️"} ${n}${hasBackdrop(k) ? t(" · **image**", " · **picture**") : t(" · dégradé", " · gradient")}`);
      return i.reply({ flags: ephemeral, embeds: [embed(0x7c4dff).setTitle(t("🎨  Fonds des images", "🎨  Picture backgrounds")).setDescription(`${lines.join("\n")}\n\n-# ${t("« Toutes les images » sert pour chaque image qui n'a pas son propre fond (sauf bienvenue et au revoir).", "\"Every picture\" is used by each picture without its own background (except welcome and goodbye).")}`)] });
    }
    const kind = i.options.getString("type") || "all";
    const label = (BG_KINDS.find((x) => x[0] === kind) || BG_KINDS[0])[1];
    if (sub === "retirer") {
      removeBackdrop(kind);
      return reply(i, ok(t(`Fond retiré pour ${label} : le dégradé coloré revient.`, `Background removed for ${label}: the colour gradient is back.`)));
    }
    const file = i.options.getAttachment?.("image");
    const link = file?.url || String(i.options.getString("lien") || "").trim();
    await i.deferReply({ flags: ephemeral });
    if (sub === "mettre") {
      if (!link) return i.editReply(no(t("Ajoute une image (option `image`) ou un lien (option `lien`).", "Add a picture (`image` option) or a link (`lien` option).")));
      const png = await fetchPng(link);
      if (!png) return i.editReply(no(t("Je n'arrive pas à lire cette image. Essaie une image PNG ou JPG classique, de moins de 10 Mo.", "I cannot read this picture. Try a normal PNG or JPG under 10 MB.")));
      try {
        saveBackdrop(kind, png);
      } catch {
        return i.editReply(no(t("Cette image n'est pas lisible.", "This picture cannot be read.")));
      }
    }
    const preview = await backdropPreview(kind === "all" ? "rank" : kind, i.member).catch(() => null);
    const content = sub === "mettre" ? ok(t(`Fond enregistré pour ${label} ! Voilà le rendu :`, `Background saved for ${label}! Here is how it looks:`)) : t(`Aperçu : ${label}`, `Preview: ${label}`);
    return i.editReply(preview ? { content, files: [new AttachmentBuilder(preview, { name: "apercu.png" })] } : { content });
  };

  /* ---------- /ticket: a ticket system set up entirely by the server (types, questions, staff, panel) ---------- */
  /* Discord shows 45 characters above a box: a longer question is cut at a word, the whole question goes inside the box */
  const qTitle = (text) => {
    const s = String(text || "").trim();
    if (s.length <= 45) return s || "?";
    const cut = s.slice(0, 44);
    return `${cut.slice(0, cut.lastIndexOf(" ") > 25 ? cut.lastIndexOf(" ") : 44).trim()}…`;
  };
  const qInput = (q, k) => {
    const box = new TextInputBuilder().setCustomId(`q${k}`).setLabel(qTitle(q.label)).setStyle(q.long ? TextInputStyle.Paragraph : TextInputStyle.Short).setRequired(q.required !== false).setMaxLength(q.long ? 1000 : 200);
    if (String(q.label).length > 45) box.setPlaceholder(String(q.label).slice(0, 100));
    return box;
  };
  const TK = () => db.cfg.ticketsys;
  const tkType = (id) => TK().types.find((x) => x.id === id) || null;
  const tkHex = (c, d = 0x8f63ff) => (/^#[0-9a-f]{6}$/i.test(c || "") ? parseInt(c.slice(1), 16) : d);
  const tkSlug = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 20) || "ticket";
  const tkFill = (text, member, type) => String(text || "").replaceAll("{user}", `${member}`).replaceAll("{server}", member.guild?.name || "").replaceAll("{type}", type?.name || "");
  const newTkType = (name, emoji = "🎫", description = "") => {
    const base = tkSlug(name);
    let id = base;
    for (let n = 2; tkType(id); n++) id = `${base}-${n}`;
    return { id, name: String(name).slice(0, 80), emoji: emoji || "🎫", description: String(description || "").slice(0, 100), message: t("Bonjour {user} ! Explique-nous ta demande, le staff va te répondre au plus vite.", "Hello {user}! Tell us what you need, the staff will answer soon."), color: "", categoryId: "", roles: [], questions: [], prefix: tkSlug(name).slice(0, 12), max: 1, ping: true };
  };
  /* the panel people use to open a ticket */
  function tkPanelBody() {
    const cfg = TK();
    const e = embed(tkHex(cfg.panel.color)).setTitle(cfg.panel.title || t("🎫  Ouvrir un ticket", "🎫  Open a ticket")).setDescription(cfg.panel.description || t("Choisis le type de ticket qui correspond à ta demande. Un salon privé s'ouvre avec le staff.", "Pick the kind of ticket that fits your request. A private channel opens with the staff."));
    if (cfg.types.length) e.addFields(cfg.types.slice(0, 25).map((x) => ({ name: `${x.emoji} ${x.name}`, value: x.description || "​", inline: cfg.types.length > 3 })));
    if (/^https?:\/\//.test(cfg.panel.image || "")) e.setImage(cfg.panel.image);
    if (!cfg.types.length) return { embeds: [e.setFooter({ text: t("Aucun type de ticket : ajoute-en avec /ticket creer", "No ticket type: add some with /ticket creer") })], components: [] };
    let components;
    if (cfg.panel.style === "menu" || cfg.types.length > 10) {
      components = [new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId("tk:pick").setPlaceholder(t("Choisis le type de ticket", "Pick the kind of ticket")).addOptions(cfg.types.slice(0, 25).map((x) => ({ label: x.name.slice(0, 100), value: x.id, description: (x.description || "").slice(0, 100) || undefined, emoji: x.emoji || undefined }))))];
    } else {
      const buttons = cfg.types.map((x) => new ButtonBuilder().setCustomId(`tk:open:${x.id}`).setLabel(x.name.slice(0, 80)).setEmoji(x.emoji || "🎫").setStyle(ButtonStyle.Primary));
      components = [];
      for (let k = 0; k < buttons.length; k += 5) components.push(new ActionRowBuilder().addComponents(buttons.slice(k, k + 5)));
    }
    return { embeds: [e], components, allowedMentions: { parse: [] } };
  }
  async function refreshTkPanels() {
    const cfg = TK();
    let n = 0;
    for (const p of [...cfg.panels]) {
      const channel = await Promise.resolve(client?.channels?.fetch?.(p.channelId)).catch(() => null);
      const message = channel ? await Promise.resolve(channel.messages?.fetch?.(p.msgId)).catch(() => null) : null;
      if (!message) {
        if (channel) cfg.panels = cfg.panels.filter((x) => x !== p);
        continue;
      }
      if (await message.edit(tkPanelBody()).then(() => true).catch(() => false)) n++;
    }
    save();
    return n;
  }
  async function postTkPanel(channel) {
    const m = await Promise.resolve(channel?.send?.(tkPanelBody())).catch(() => null);
    if (!m?.id) return null;
    TK().panels = [...TK().panels, { channelId: channel.id, msgId: m.id }].slice(-10);
    save(true);
    return m;
  }
  const tkIsStaff = (member, type) => Boolean(member?.permissions?.has?.(P.ManageGuild) || (type?.roles || []).some((r) => member?.roles?.cache?.has?.(r)));
  /* opening: the questions first (if any), then the private channel */
  async function tkOpen(i, typeId) {
    const type = tkType(typeId);
    if (!type) return reply(i, no(t("Ce type de ticket n'existe plus.", "This kind of ticket no longer exists.")));
    const mine = Object.entries(db.tks).filter(([ch, x]) => x.user === i.user.id && x.type === type.id && i.guild.channels.cache.get(ch));
    if (type.max && mine.length >= type.max) return reply(i, no(t(`Tu as déjà un ticket **${type.name}** ouvert : <#${mine[0][0]}>`, `You already have an open **${type.name}** ticket: <#${mine[0][0]}>`)));
    if (type.questions.length) {
      const modal = new ModalBuilder().setCustomId(`tk:m:${type.id}`).setTitle(`${type.emoji} ${type.name}`.slice(0, 45));
      type.questions.slice(0, 5).forEach((q, k) =>
        modal.addComponents(new ActionRowBuilder().addComponents(qInput(q, k)))
      );
      return i.showModal(modal);
    }
    return tkCreate(i, type, []);
  }
  async function tkCreate(i, type, answers) {
    await i.deferReply({ flags: ephemeral });
    const guild = i.guild;
    const me = client?.user?.id;
    const allow = [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles, P.EmbedLinks];
    const overwrites = [
      { id: guild.id, deny: [P.ViewChannel] },
      { id: i.user.id, allow },
      ...type.roles.filter((r) => guild.roles.cache.get(r)).map((r) => ({ id: r, allow })),
      ...(me ? [{ id: me, allow: [...allow, P.ManageChannels] }] : []),
    ];
    db.tkN = (db.tkN || 0) + 1;
    const name = `${type.prefix || "ticket"}-${(i.member?.displayName || i.user.username || "membre").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || db.tkN}`.slice(0, 90);
    const channel = await Promise.resolve(guild.channels.create({ name, type: ChannelType.GuildText, parent: type.categoryId && guild.channels.cache.get(type.categoryId) ? type.categoryId : undefined, topic: `tk-ticket:${i.user.id}:${type.id} · ${type.name}`, permissionOverwrites: overwrites, reason: "ticket" })).catch(() => null);
    if (!channel) return i.editReply(no(t("Je n'ai pas pu créer le ticket : il me faut la permission « Gérer les salons ».", "I could not create the ticket: I need the Manage Channels permission.")));
    db.tks[channel.id] = { type: type.id, user: i.user.id, n: db.tkN, at: Date.now(), claimed: "" };
    save(true);
    const e = embed(tkHex(type.color)).setTitle(`${type.emoji} ${type.name}  ·  #${db.tkN}`).setDescription(tkFill(type.message, i.member || i.user, type) || "​").setFooter({ text: t("Le staff va te répondre ici.", "The staff will answer here.") });
    answers.forEach((a, k) => a && e.addFields({ name: String(type.questions[k]?.label || `Question ${k + 1}`).slice(0, 256), value: String(a).slice(0, 1024) }));
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("tk:claim").setLabel(t("Prendre en charge", "Claim")).setEmoji("🙋").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId("tk:close").setLabel(t("Fermer", "Close")).setEmoji("🔒").setStyle(ButtonStyle.Danger)
    );
    const pings = type.ping ? type.roles.filter((r) => guild.roles.cache.get(r)) : [];
    await channel.send({ content: `${i.user}${pings.length ? ` ${pings.map((r) => `<@&${r}>`).join(" ")}` : ""}`, embeds: [e], components: [row], allowedMentions: { users: [i.user.id], roles: pings } }).catch(() => {});
    log(guild, `🎫 **Ticket ${type.name}** ouvert par ${i.user} : ${channel}`, tkHex(type.color));
    return i.editReply(ok(t(`Ton ticket est ouvert : ${channel}`, `Your ticket is open: ${channel}`)));
  }
  async function tkButton(i, kind, arg) {
    if (kind === "open") return tkOpen(i, arg);
    if (kind === "pick") return tkOpen(i, i.values?.[0] || "");
    if (kind === "m") {
      const type = tkType(arg);
      if (!type) return reply(i, no(t("Ce type de ticket n'existe plus.", "This kind of ticket no longer exists.")));
      const answers = type.questions.slice(0, 5).map((_, k) => String(i.fields.getTextInputValue(`q${k}`) || "").trim());
      return tkCreate(i, type, answers);
    }
    const tk = db.tks[i.channelId];
    if (!tk) return reply(i, no(t("Ce salon n'est pas un ticket.", "This channel is not a ticket.")));
    const type = tkType(tk.type);
    if (kind === "claim") {
      if (!tkIsStaff(i.member, type)) return reply(i, no(t("Seul le staff peut prendre un ticket en charge.", "Only the staff can claim a ticket.")));
      if (tk.claimed) return reply(i, no(t(`Déjà pris en charge par <@${tk.claimed}>.`, `Already claimed by <@${tk.claimed}>.`)));
      tk.claimed = i.user.id;
      save();
      return i.reply({ embeds: [embed(tkHex(type?.color)).setDescription(t(`🙋 ${i.user} prend en charge ce ticket.`, `🙋 ${i.user} claimed this ticket.`))] });
    }
    if (kind === "close") {
      if (i.user.id !== tk.user && !tkIsStaff(i.member, type)) return reply(i, no(t("Tu ne peux pas fermer ce ticket.", "You cannot close this ticket.")));
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId("tk:closeyes").setLabel(t("Oui, fermer", "Yes, close")).setEmoji("🔒").setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId("tk:closeno").setLabel(t("Annuler", "Cancel")).setStyle(ButtonStyle.Secondary)
      );
      return i.reply({ content: t("Fermer ce ticket ? Une copie de la conversation est gardée dans les logs.", "Close this ticket? A copy of the conversation is kept in the logs."), components: [row], flags: ephemeral });
    }
    if (kind === "closeno") return i.update({ content: t("Le ticket reste ouvert.", "The ticket stays open."), components: [] });
    if (kind === "closeyes") {
      if (i.user.id !== tk.user && !tkIsStaff(i.member, type)) return reply(i, no(t("Tu ne peux pas fermer ce ticket.", "You cannot close this ticket.")));
      await i.update({ content: t("🔒 Fermeture du ticket…", "🔒 Closing the ticket…"), components: [] }).catch(() => {});
      delete db.tks[i.channelId];
      save(true);
      return closeTicketChannel(i.channel, i.user, "ticket fermé");
    }
  }
  async function tkAutocomplete(i) {
    const q = String(i.options.getFocused?.() || "").toLowerCase();
    return i.respond(TK().types.filter((x) => !q || x.name.toLowerCase().includes(q) || x.id.includes(q)).slice(0, 25).map((x) => ({ name: `${x.emoji} ${x.name}`.slice(0, 100), value: x.id }))).catch(() => {});
  }
  H.ticket = async (i) => {
    const sub = i.options.getSubcommand();
    // inside a ticket: add or remove someone (the staff of that ticket)
    if (sub === "ajouter" || sub === "retirer-membre") {
      const tk = db.tks[i.channelId];
      if (!tk) return reply(i, no(t("Utilise cette commande dans un ticket.", "Use this command inside a ticket.")));
      if (!tkIsStaff(i.member, tkType(tk.type))) return reply(i, no(t("Réservé au staff du ticket.", "Only for the ticket's staff.")));
      const user = i.options.getUser("membre");
      const done = sub === "ajouter" ? await Promise.resolve(i.channel.permissionOverwrites?.edit?.(user.id, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true })).then(() => true).catch(() => false) : await Promise.resolve(i.channel.permissionOverwrites?.delete?.(user.id)).then(() => true).catch(() => false);
      return i.reply({ content: done ? (sub === "ajouter" ? t(`➕ ${user} a été ajouté au ticket.`, `➕ ${user} was added to the ticket.`) : t(`➖ ${user} a été retiré du ticket.`, `➖ ${user} was removed from the ticket.`)) : no(t("Je n'ai pas pu changer les accès.", "I could not change the access.")), allowedMentions: { parse: [] } });
    }
    if (need_perm(i, P.ManageGuild)) return;
    const cfg = TK();
    if (sub === "liste") {
      const lines = cfg.types.map((x) => `${x.emoji} **${x.name}** \`${x.id}\` · ${x.questions.length} question(s) · ${x.roles.length ? x.roles.map((r) => `<@&${r}>`).join(" ") : t("*aucun rôle staff*", "*no staff role*")}${x.categoryId ? ` · <#${x.categoryId}>` : ""}`);
      return i.reply({ flags: ephemeral, allowedMentions: { parse: [] }, embeds: [embed(tkHex(cfg.panel.color)).setTitle(t("🎫  Types de tickets", "🎫  Ticket types")).setDescription(lines.join("\n") || t("*Aucun. Crée-en un avec `/ticket creer`.*", "*None. Make one with `/ticket creer`.*"))] });
    }
    if (sub === "creer") {
      if (cfg.types.length >= 25) return reply(i, no(t("25 types de tickets au maximum.", "25 ticket types at most.")));
      const x = newTkType(i.options.getString("nom"), i.options.getString("emoji") || "🎫", i.options.getString("description") || "");
      cfg.types.push(x);
      save(true);
      const n = await refreshTkPanels();
      return reply(i, ok(t(`Type **${x.emoji} ${x.name}** créé (\`${x.id}\`).${n ? ` ${n} panel(s) mis à jour.` : ""}\nRègle-le avec \`/ticket modifier\`, \`/ticket question\` et \`/ticket staff\`, puis poste le panel avec \`/ticket panel\`.`, `Type **${x.emoji} ${x.name}** made (\`${x.id}\`).`)));
    }
    if (sub === "panel") {
      for (const [opt, key] of [["titre", "title"], ["texte", "description"], ["image", "image"]]) {
        const v = i.options.getString(opt);
        if (v !== null) cfg.panel[key] = ["défaut", "defaut", "aucune", "-"].includes(v.trim().toLowerCase()) ? "" : v.slice(0, key === "description" ? 4000 : 500);
      }
      const col = i.options.getString("couleur");
      if (col !== null) {
        const c = colourOf(col);
        if (c === null) return reply(i, no(t("Couleur invalide : mets un code comme `#8f63ff`.", "Invalid colour: use a code like `#8f63ff`.")));
        cfg.panel.color = c;
      }
      const style = i.options.getString("style");
      if (style) cfg.panel.style = style;
      save(true);
      await i.deferReply({ flags: ephemeral });
      const updated = await refreshTkPanels();
      const channel = i.options.getChannel("salon") || (i.options.getBoolean("poster") === false ? null : i.channel);
      if (!channel) return i.editReply(ok(t(`Panel enregistré. ${updated} panel(s) déjà postés mis à jour.`, `Panel saved. ${updated} posted panel(s) updated.`)));
      const m = await postTkPanel(channel);
      return i.editReply(m ? ok(t(`Panel posté dans ${channel}.${updated ? ` ${updated} autre(s) panel(s) mis à jour.` : ""}`, `Panel posted in ${channel}.`)) : no(t("Je n'ai pas pu poster le panel dans ce salon.", "I could not post the panel in this channel.")));
    }
    const type = tkType(i.options.getString("type"));
    if (!type) return reply(i, no(t("Type de ticket introuvable : choisis-le dans la liste.", "Ticket type not found: pick it from the list.")));
    if (sub === "supprimer") {
      cfg.types = cfg.types.filter((x) => x !== type);
      save(true);
      await refreshTkPanels();
      return reply(i, ok(t(`Type **${type.name}** supprimé. Les tickets déjà ouverts restent.`, `Type **${type.name}** deleted. Open tickets stay.`)));
    }
    if (sub === "staff") {
      const role = i.options.getRole("role");
      type.roles = type.roles.includes(role.id) ? type.roles.filter((r) => r !== role.id) : [...type.roles, role.id];
      save(true);
      return reply(i, ok(t(`Staff de **${type.name}** : ${type.roles.map((r) => `<@&${r}>`).join(" ") || "*personne (seulement les admins)*"}`, `Staff of **${type.name}**: ${type.roles.map((r) => `<@&${r}>`).join(" ") || "*nobody (admins only)*"}`)));
    }
    if (sub === "question") {
      const action = i.options.getString("action");
      if (action === "vider") type.questions = [];
      else if (action === "retirer") {
        const n = i.options.getInteger("numero");
        if (!n || n > type.questions.length) return reply(i, no(t("Numéro de question invalide.", "Invalid question number.")));
        type.questions.splice(n - 1, 1);
      } else {
        if (type.questions.length >= 5) return reply(i, no(t("5 questions au maximum (limite de Discord).", "5 questions at most (Discord's limit).")));
        const text = String(i.options.getString("texte") || "").trim();
        if (!text) return reply(i, no(t("Écris la question dans l'option `texte`.", "Write the question in the `texte` option.")));
        type.questions.push({ label: text.slice(0, 100), required: i.options.getBoolean("obligatoire") !== false, long: Boolean(i.options.getBoolean("longue")) });
      }
      save(true);
      return reply(i, ok(t(`Questions de **${type.name}** :\n${type.questions.map((q, k) => `**${k + 1}.** ${q.label}${q.required === false ? " *(facultative)*" : ""}${q.long ? " *(longue)*" : ""}`).join("\n") || "*aucune : le ticket s'ouvre directement*"}`, `Questions of **${type.name}**:\n${type.questions.map((q, k) => `**${k + 1}.** ${q.label}`).join("\n") || "*none*"}`)));
    }
    if (sub === "modifier") {
      const str = (opt) => i.options.getString(opt);
      if (str("nom") !== null) type.name = str("nom").slice(0, 80);
      if (str("emoji") !== null) type.emoji = str("emoji").trim().slice(0, 40) || "🎫";
      if (str("description") !== null) type.description = str("description").slice(0, 100);
      if (str("message") !== null) type.message = str("message").replace(/\\n/g, "\n").slice(0, 4000);
      if (str("prefixe") !== null) type.prefix = tkSlug(str("prefixe")).slice(0, 20);
      if (str("couleur") !== null) {
        const c = colourOf(str("couleur"));
        if (c === null) return reply(i, no(t("Couleur invalide : mets un code comme `#8f63ff`.", "Invalid colour: use a code like `#8f63ff`.")));
        type.color = c;
      }
      const cat = i.options.getChannel("categorie");
      if (cat) type.categoryId = cat.id;
      const max = i.options.getInteger("limite");
      if (max !== null) type.max = max;
      const ping = i.options.getBoolean("ping_staff");
      if (ping !== null) type.ping = ping;
      save(true);
      const n = await refreshTkPanels();
      const e = embed(tkHex(type.color)).setTitle(`${type.emoji} ${type.name}`).setDescription(tkFill(type.message, i.member || i.user, type)).addFields(
        { name: t("Description", "Description"), value: type.description || "—", inline: true },
        { name: t("Catégorie", "Category"), value: type.categoryId ? `<#${type.categoryId}>` : t("aucune", "none"), inline: true },
        { name: t("Nom des salons", "Channel names"), value: `\`${type.prefix}-pseudo\``, inline: true },
        { name: t("Limite par membre", "Limit per member"), value: type.max ? String(type.max) : t("aucune", "none"), inline: true },
        { name: t("Ping du staff", "Staff ping"), value: type.ping ? t("oui", "yes") : t("non", "no"), inline: true }
      );
      return i.reply({ flags: ephemeral, content: ok(t(`**${type.name}** modifié.${n ? ` ${n} panel(s) mis à jour.` : ""} Aperçu du message dans le ticket :`, `**${type.name}** changed.`)), embeds: [e], allowedMentions: { parse: [] } });
    }
  };

  /* ---------- /musique: audio links and files, a queue and a panel that everyone in the voice channel can use ---------- */
  let VOICE_LIB;
  const voiceLib = () => {
    if (VOICE_LIB === undefined) {
      try {
        VOICE_LIB = require("@discordjs/voice");
      } catch {
        VOICE_LIB = null;
      }
    }
    return VOICE_LIB;
  };
  const ffmpegBin = () => {
    try {
      return require("ffmpeg-static") || "ffmpeg";
    } catch {
      return "ffmpeg";
    }
  };
  const MUSIC_MISSING = () => t("La musique n'est pas installée sur l'hébergeur : ajoute `\"@discordjs/voice\": \"^0.19.2\"` et `\"ffmpeg-static\": \"^5.3.0\"` dans **package.json** (dependencies), puis redémarre.", "Music is not installed on the host: add @discordjs/voice and ffmpeg-static to package.json, then restart.");
  const music = new Map(); // guild id -> what is playing there
  /* only http(s) links to the internet: no file of the host, no address of its own network */
  function musicUrlOk(u) {
    let url;
    try {
      url = new URL(String(u || "").trim());
    } catch {
      return null;
    }
    if (!/^https?:$/.test(url.protocol)) return null;
    const h = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || /^(0|10|127)\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h) || h === "::1" || /^f[cd]/.test(h) || /^fe80/.test(h) || /^\d+$/.test(h)) return null;
    return url.href;
  }
  const isStreamSite = (u) => /(^|\.)(youtube\.com|youtu\.be|spotify\.com|deezer\.com|music\.apple\.com|soundcloud\.com|tiktok\.com)$/i.test((() => { try { return new URL(u).hostname; } catch { return ""; } })());
  const fmtTime = (s) => (s >= 3600 ? `${Math.floor(s / 3600)}:` : "") + `${String(Math.floor((s % 3600) / 60)).padStart(s >= 3600 ? 2 : 1, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  function musicPanel(st) {
    const now = st?.now;
    const e = embed(0x8f63ff).setTitle(t("🎵  Musique", "🎵  Music"));
    if (now) {
      const played = Math.floor(musicElapsed(st));
      e.setDescription(`${st.paused ? "⏸️" : "▶️"} **${now.title}**\n${t("Demandé par", "Asked by")} <@${now.by}> · ⏱️ ${fmtTime(played)}`);
    } else e.setDescription(t("Rien ne joue. Lance un son avec `/musique jouer`.", "Nothing is playing. Use `/musique jouer`."));
    const next = st?.queue?.slice(0, 5).map((x, k) => `\`${k + 1}.\` ${x.title}`) || [];
    e.addFields(
      { name: t("📜 À suivre", "📜 Up next"), value: next.length ? next.join("\n") + (st.queue.length > 5 ? `\n… +${st.queue.length - 5}` : "") : t("*file vide*", "*empty queue*") },
      { name: "🔊 Volume", value: `${st?.volume ?? db.cfg.music.volume}%`, inline: true },
      { name: t("🔁 Boucle", "🔁 Loop"), value: st?.loop ? t("oui", "on") : t("non", "off"), inline: true },
      { name: t("🎧 Salon", "🎧 Channel"), value: st?.channelId ? `<#${st.channelId}>` : "—", inline: true }
    );
    e.setFooter({ text: t("Tout le monde dans le vocal peut utiliser les boutons.", "Everyone in the voice channel can use the buttons.") });
    const b = (id, emoji, style = ButtonStyle.Secondary, disabled = false) => new ButtonBuilder().setCustomId(`mu:${id}`).setEmoji(emoji).setStyle(style).setDisabled(disabled);
    const rows = [
      new ActionRowBuilder().addComponents(b("pause", st?.paused ? "▶️" : "⏸️", ButtonStyle.Primary, !now), b("skip", "⏭️", ButtonStyle.Secondary, !now), b("stop", "⏹️", ButtonStyle.Danger, !st), b("loop", "🔁", st?.loop ? ButtonStyle.Success : ButtonStyle.Secondary), b("queue", "📜")),
      new ActionRowBuilder().addComponents(b("voldown", "🔉"), b("volup", "🔊"), b("shuffle", "🔀", ButtonStyle.Secondary, !(st?.queue?.length > 1))),
    ];
    return { embeds: [e], components: rows, allowedMentions: { parse: [] } };
  }
  const musicElapsed = (st) => (st?.now ? (st.offset || 0) + (st.resource?.playbackDuration || 0) / 1000 : 0);
  async function musicRefresh(st) {
    if (!st?.panel) return;
    await st.panel.edit(musicPanel(st)).catch(() => (st.panel = null));
  }
  function musicKill(st) {
    try {
      st.proc?.kill("SIGKILL");
    } catch {
      /* already gone */
    }
    st.proc = null;
  }
  /* ffmpeg reads the link and makes Opus for Discord; the volume is applied there (changing it restarts at the same second) */
  function musicStart(st, track, seek = 0) {
    const V = voiceLib();
    musicKill(st);
    const { spawn } = require("child_process");
    const args = ["-hide_banner", "-loglevel", "error", "-protocol_whitelist", "http,https,tcp,tls,crypto", "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5"];
    if (seek > 1) args.push("-ss", String(Math.floor(seek)));
    args.push("-i", track.url, "-vn", "-af", `volume=${(st.volume / 100).toFixed(2)}`, "-c:a", "libopus", "-b:a", "128k", "-ar", "48000", "-ac", "2", "-f", "ogg", "pipe:1");
    const proc = spawn(ffmpegBin(), args, { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    proc.stderr.on("data", (d) => (err = (err + d).slice(-300)));
    proc.on("error", (e) => console.error("⚠️ Music: ffmpeg could not start:", e?.message || e));
    proc.on("close", (code) => code && code !== 255 && err && console.error(`⚠️ Music: ${track.title}: ${err.trim().split("\n").pop()}`));
    st.proc = proc;
    st.now = track;
    st.offset = seek;
    st.resource = V.createAudioResource(proc.stdout, { inputType: V.StreamType.OggOpus });
    st.player.play(st.resource);
    if (st.paused) st.player.pause();
  }
  function musicNext(st) {
    if (st.stopping) return;
    const skipped = st.skip;
    st.skip = false;
    if (st.loop && st.now && !skipped) return musicStart(st, st.now);
    const track = st.queue.shift();
    if (!track) {
      st.now = null;
      musicKill(st);
      musicRefresh(st);
      clearTimeout(st.idle);
      st.idle = setTimeout(() => !st.now && musicLeave(st.guildId), 3 * 60_000); // nothing more to play: leave after 3 minutes
      return;
    }
    clearTimeout(st.idle);
    musicStart(st, track);
    musicRefresh(st);
  }
  function musicLeave(guildId) {
    const st = music.get(guildId);
    if (!st) return;
    st.stopping = true;
    clearTimeout(st.idle);
    clearInterval(st.tick);
    musicKill(st);
    try {
      st.player.stop(true);
      st.conn.destroy();
    } catch {
      /* already left */
    }
    music.delete(guildId);
    if (st.panel) st.panel.edit(musicPanel(null)).catch(() => {});
  }
  /* the bot comes into the voice channel of the member (or is already there) */
  async function musicJoin(i) {
    const V = voiceLib();
    if (!V) return { error: MUSIC_MISSING() };
    const vc = i.member?.voice?.channel;
    const cur = music.get(i.guild.id);
    if (cur) {
      if (!vc || vc.id !== cur.channelId) return { error: t(`Rejoins d'abord le vocal <#${cur.channelId}> pour contrôler la musique.`, `Join <#${cur.channelId}> first to control the music.`) };
      return { st: cur };
    }
    if (!vc) return { error: t("Rejoins d'abord un salon vocal.", "Join a voice channel first.") };
    const conn = V.joinVoiceChannel({ channelId: vc.id, guildId: i.guild.id, adapterCreator: i.guild.voiceAdapterCreator, selfDeaf: true });
    try {
      await V.entersState(conn, V.VoiceConnectionStatus.Ready, 20_000);
    } catch {
      conn.destroy();
      return { error: t("Je n'arrive pas à rejoindre le vocal (permissions « Se connecter » et « Parler » ?).", "I cannot join the voice channel (Connect and Speak permissions?).") };
    }
    const player = V.createAudioPlayer({ behaviors: { noSubscriber: V.NoSubscriberBehavior.Play } });
    conn.subscribe(player);
    const st = { guildId: i.guild.id, channelId: vc.id, conn, player, queue: [], now: null, volume: Math.max(5, Math.min(150, Number(db.cfg.music.volume) || 60)), loop: false, paused: false, panel: null, offset: 0 };
    player.on(V.AudioPlayerStatus.Idle, () => musicNext(st));
    player.on("error", (e) => console.error("⚠️ Music:", e?.message || e));
    conn.on(V.VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([V.entersState(conn, V.VoiceConnectionStatus.Signalling, 5_000), V.entersState(conn, V.VoiceConnectionStatus.Connecting, 5_000)]);
      } catch {
        musicLeave(st.guildId); // kicked or moved away for good
      }
    });
    st.tick = setInterval(() => {
      const ch = i.guild.channels.cache.get(st.channelId);
      const humans = ch?.members ? [...ch.members.values()].filter((m) => !m.user?.bot).length : 1;
      if (!humans) {
        st.alone = (st.alone || 0) + 1;
        if (st.alone >= 4) musicLeave(st.guildId); // alone for 2 minutes
      } else st.alone = 0;
      if (st.now && !st.paused) musicRefresh(st);
    }, 30_000);
    music.set(i.guild.id, st);
    return { st };
  }
  async function musicShowPanel(i, st, note) {
    const old = st.panel;
    st.panel = await Promise.resolve(i.channel?.send?.(musicPanel(st))).catch(() => null);
    if (old && old !== st.panel) old.delete().catch(() => {});
    return note;
  }
  async function musicAdd(i, track) {
    const { st, error } = await musicJoin(i);
    if (error) return error;
    if (st.queue.length >= 100) return t("La file est pleine (100 titres).", "The queue is full (100 tracks).");
    if (!st.now) musicStart(st, track);
    else st.queue.push(track);
    clearTimeout(st.idle);
    if (!st.panel || st.panel.channelId !== i.channelId) await musicShowPanel(i, st);
    else musicRefresh(st);
    return st.now === track ? t(`▶️ **${track.title}** joue maintenant.`, `▶️ **${track.title}** is playing.`) : t(`➕ **${track.title}** ajouté à la file (${st.queue.length}).`, `➕ **${track.title}** queued (${st.queue.length}).`);
  }
  /* a control (button or command) */
  async function musicControl(i, what, value) {
    const st = music.get(i.guild.id);
    if (!st) return t("Rien ne joue en ce moment.", "Nothing is playing right now.");
    if (i.member?.voice?.channelId !== st.channelId) return t(`Rejoins le vocal <#${st.channelId}> pour contrôler la musique.`, `Join <#${st.channelId}> to control the music.`);
    let note = "";
    if (what === "pause") {
      st.paused = !st.paused;
      if (st.paused) st.player.pause();
      else st.player.unpause();
      note = st.paused ? t("⏸️ En pause.", "⏸️ Paused.") : t("▶️ C'est reparti.", "▶️ Playing again.");
    } else if (what === "skip") {
      note = t(`⏭️ **${st.now?.title || "—"}** passé.`, `⏭️ Skipped **${st.now?.title || "—"}**.`);
      st.skip = true;
      musicKill(st);
      st.player.stop(true);
      return note; // Idle -> the next one, and the panel follows
    } else if (what === "stop") {
      musicLeave(i.guild.id);
      return t("⏹️ Musique arrêtée, à plus !", "⏹️ Music stopped, bye!");
    } else if (what === "loop") {
      st.loop = !st.loop;
      note = st.loop ? t("🔁 Boucle sur le titre en cours.", "🔁 Looping the current track.") : t("🔁 Boucle coupée.", "🔁 Loop off.");
    } else if (what === "shuffle") {
      for (let k = st.queue.length - 1; k > 0; k--) {
        const j = Math.floor(Math.random() * (k + 1));
        [st.queue[k], st.queue[j]] = [st.queue[j], st.queue[k]];
      }
      note = t("🔀 File mélangée.", "🔀 Queue shuffled.");
    } else if (what === "volume" || what === "volup" || what === "voldown") {
      const v = what === "volume" ? value : st.volume + (what === "volup" ? 10 : -10);
      st.volume = Math.max(5, Math.min(150, Math.round(v)));
      if (st.now) musicStart(st, st.now, musicElapsed(st)); // same second, new volume
      note = `🔊 Volume : **${st.volume}%**`;
    } else if (what === "queue") {
      const lines = st.queue.slice(0, 20).map((x, k) => `\`${k + 1}.\` ${x.title} · <@${x.by}>`);
      return `${st.now ? `▶️ **${st.now.title}**\n` : ""}${lines.join("\n") || t("*La file est vide.*", "*The queue is empty.*")}${st.queue.length > 20 ? `\n… +${st.queue.length - 20}` : ""}`;
    }
    musicRefresh(st);
    return note;
  }
  async function musicButton(i, kind) {
    const note = await musicControl(i, kind);
    return i.reply({ content: note, flags: ephemeral, allowedMentions: { parse: [] } });
  }
  H.musique = async (i) => {
    const sub = i.options.getSubcommand();
    if (!voiceLib()) return reply(i, no(MUSIC_MISSING()));
    if (sub === "jouer") {
      let track;
      {
        const file = i.options.getAttachment("fichier");
        const link = i.options.getString("lien");
        if (file) {
          if (!/^(audio|video)\//.test(file.contentType || "") && !/\.(mp3|ogg|opus|wav|flac|m4a|aac|webm|mp4)$/i.test(file.name || "")) return reply(i, no(t("Ce fichier n'est pas un son (mp3, ogg, wav, m4a…).", "This file is not audio.")));
          track = { title: String(file.name || "fichier").replace(/\.[a-z0-9]+$/i, "").slice(0, 80), url: file.url, by: i.user.id };
        } else if (link) {
          const url = musicUrlOk(link);
          if (!url) return reply(i, no(t("Ce lien n'est pas valide (il faut un lien http ou https).", "This link is not valid (http or https).")));
          if (isStreamSite(url)) return reply(i, no(t("YouTube, Spotify, Deezer, SoundCloud… ne sont pas pris en charge (leurs règles l'interdisent). Mets plutôt un **lien direct vers un fichier audio** ou envoie un **fichier**.", "YouTube, Spotify… are not supported. Use a direct audio link or a file.")));
          track = { title: decodeURIComponent(new URL(url).pathname.split("/").pop() || new URL(url).hostname).replace(/\.[a-z0-9]+$/i, "").slice(0, 80) || "son", url, by: i.user.id };
        } else return reply(i, no(t("Mets un `lien` vers un son ou envoie un `fichier`.", "Give a `lien` or a `fichier`.")));
      }
      await i.deferReply({ flags: ephemeral });
      return i.editReply({ content: await musicAdd(i, track), allowedMentions: { parse: [] } });
    }
    if (sub === "panel") {
      const st = music.get(i.guild.id);
      if (!st) {
        await i.reply({ ...musicPanel(null), flags: undefined }).catch(() => {});
        return;
      }
      await musicShowPanel(i, st);
      return reply(i, ok(t("Panel de musique posté.", "Music panel posted.")));
    }
    const map = { pause: "pause", passer: "skip", stop: "stop", boucle: "loop", melanger: "shuffle", file: "queue", volume: "volume" };
    const note = await musicControl(i, map[sub], i.options.getInteger("niveau"));
    return i.reply({ content: note, flags: ephemeral, allowedMentions: { parse: [] } });
  };

  /* ---------- /backup: the server (channels, roles, who has which role) and every setting and stat of the bot, in one file ---------- */
  const BACKUP_DIR = path.join(process.env.DATA_DIR || __dirname, "backups");
  const BACKUP_KEEP = 10;
  const backupConfirm = new Map(); // user id -> { id, what, exp }
  const backupList = () => {
    try {
      return fs
        .readdirSync(BACKUP_DIR)
        .filter((f) => /^[\w-]+\.json$/.test(f))
        .map((f) => {
          try {
            const b = JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, f), "utf8"));
            return { id: f.slice(0, -5), name: b.name || "", at: b.at || 0, by: b.by || "", channels: b.server?.channels?.length || 0, roles: b.server?.roles?.length || 0, members: Object.keys(b.data?.xp || {}).length };
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .sort((a, b) => b.at - a.at);
    } catch {
      return [];
    }
  };
  const backupRead = (id) => {
    if (!/^[\w-]+$/.test(String(id || ""))) return null;
    try {
      return JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, `${id}.json`), "utf8"));
    } catch {
      return null;
    }
  };
  const backupOk = (b) => Boolean(b && b.azariBackup === 1 && b.server && Array.isArray(b.server.channels) && Array.isArray(b.server.roles) && b.data && typeof b.data === "object" && b.data.cfg);
  function backupStore(b) {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const id = `${new Date(b.at).toISOString().slice(0, 16).replace(/[:T]/g, "-")}-${crypto.randomBytes(2).toString("hex")}`;
    fs.writeFileSync(path.join(BACKUP_DIR, `${id}.json`), JSON.stringify(b));
    // only the last ones are kept on the host (the files sent on Discord stay)
    for (const old of backupList().slice(BACKUP_KEEP)) fs.rmSync(path.join(BACKUP_DIR, `${old.id}.json`), { force: true });
    return id;
  }
  async function makeBackup(guild, name, by) {
    await Promise.resolve(guild.members?.fetch?.()).catch(() => null);
    save(true);
    const b = { azariBackup: 1, name: String(name || "").slice(0, 60), at: Date.now(), by: by || "", guild: { id: guild.id, name: guild.name }, server: snapshotGuild(guild), data: JSON.parse(JSON.stringify(db)) };
    const id = backupStore(b);
    return { id, b };
  }
  const backupFile = (id, b) => new AttachmentBuilder(Buffer.from(JSON.stringify(b)), { name: `azari-backup-${id}.json` });
  const backupLine = (x) => `\`${x.id}\`${x.name ? ` **${x.name}**` : ""} · <t:${Math.floor(x.at / 1000)}:R> · ${x.channels} salons, ${x.roles} rôles, ${x.members} membres avec de l'XP`;
  /* the bot's data are put back: everything the backup had replaces what is there now */
  function backupRestoreData(data) {
    fs.writeFileSync(`${FILE}.before-restore`, JSON.stringify(db)); // just in case
    fs.writeFileSync(FILE, JSON.stringify(data));
    load();
    save(true);
    gfx.setTheme?.(db.cfg.theme);
  }
  async function backupAutoTick() {
    const cfg = db.cfg.backup;
    if (!cfg.channelId || !(cfg.everyH > 0) || Date.now() - (cfg.lastAt || 0) < cfg.everyH * 3600_000) return;
    const channel = await Promise.resolve(client?.channels?.fetch?.(cfg.channelId)).catch(() => null);
    if (!channel?.guild || !channel.send) return;
    cfg.lastAt = Date.now();
    save(true);
    const { id, b } = await makeBackup(channel.guild, t("automatique", "automatic"), "");
    await channel.send({ content: t(`💾 Sauvegarde automatique \`${id}\` : ${b.server.channels.length} salons, ${b.server.roles.length} rôles, toutes les données du bot. Garde ce fichier : \`/backup charger fichier:\` le remet.`, `💾 Automatic backup \`${id}\`.`), files: [backupFile(id, b)] }).catch((e) => console.error("⚠️ Backup:", e?.message || e));
  }
  H.backup = async (i) => {
    if (need_perm(i, P.Administrator)) return;
    const sub = i.options.getSubcommand();
    if (sub.startsWith("membres-")) return H.backup_membres(i, sub);
    if (sub === "creer") {
      await i.deferReply({ flags: ephemeral });
      const { id, b } = await makeBackup(i.guild, i.options.getString("nom"), i.user.id);
      return i.editReply({
        content: ok(t(`Sauvegarde \`${id}\` faite : **${b.server.channels.length}** salons et catégories, **${b.server.roles.length}** rôles, les rôles de **${Object.keys(b.server.members || {}).length}** membres, et toutes les données du bot (XP, pièces, réglages, tickets, vouches…).\n📎 **Télécharge le fichier ci-dessous** et garde-le : s'il arrive quelque chose à l'hébergeur, \`/backup charger fichier:\` remet tout.`, `Backup \`${id}\` done. Download the file below and keep it.`)),
        files: [backupFile(id, b)],
      });
    }
    if (sub === "liste") {
      const list = backupList();
      const cfg = db.cfg.backup;
      return i.reply({ flags: ephemeral, allowedMentions: { parse: [] }, embeds: [embed(0x8f63ff).setTitle(t("💾  Sauvegardes", "💾  Backups")).setDescription(list.map(backupLine).join("\n") || t("*Aucune. Fais-en une avec `/backup creer`.*", "*None yet.*")).addFields({ name: t("Automatique", "Automatic"), value: cfg.channelId && cfg.everyH > 0 ? t(`toutes les **${cfg.everyH} h** dans <#${cfg.channelId}>`, `every ${cfg.everyH} h in <#${cfg.channelId}>`) : t("coupée (`/backup auto`)", "off (`/backup auto`)") }).setFooter({ text: t(`Les ${BACKUP_KEEP} dernières sont gardées sur l'hébergeur.`, `The last ${BACKUP_KEEP} are kept on the host.`) })] });
    }
    if (sub === "auto") {
      const channel = i.options.getChannel("salon");
      const every = i.options.getInteger("heures");
      const cfg = db.cfg.backup;
      if (every === 0) {
        cfg.channelId = "";
        save(true);
        return reply(i, ok(t("Sauvegarde automatique coupée.", "Automatic backup off.")));
      }
      if (!channel) return reply(i, no(t("Choisis le salon (privé, réservé au staff) où envoyer les sauvegardes.", "Pick the (private) channel for the backups.")));
      cfg.channelId = channel.id;
      cfg.everyH = every || 24;
      cfg.lastAt = 0; // the first one right away
      save(true);
      backupAutoTick().catch(() => {});
      return reply(i, ok(t(`Une sauvegarde sera envoyée dans ${channel} toutes les **${cfg.everyH} h** (la première maintenant). ⚠️ Mets ce salon en **privé** : le fichier contient les réglages du serveur.`, `A backup will be sent in ${channel} every ${cfg.everyH} h.`)));
    }
    if (sub === "supprimer") {
      const id = i.options.getString("id");
      if (!backupRead(id)) return reply(i, no(t("Sauvegarde introuvable : choisis-la dans la liste.", "Backup not found.")));
      fs.rmSync(path.join(BACKUP_DIR, `${id}.json`), { force: true });
      return reply(i, ok(t(`Sauvegarde \`${id}\` supprimée.`, `Backup \`${id}\` deleted.`)));
    }
    if (sub === "charger") {
      const what = i.options.getString("quoi") || "tout";
      let id = i.options.getString("id");
      const file = i.options.getAttachment("fichier");
      if (file) {
        await i.deferReply({ flags: ephemeral });
        const b = file.size <= 25_000_000 ? await fetch(file.url, { signal: AbortSignal.timeout(20_000) }).then((r) => r.json()).catch(() => null) : null;
        if (!backupOk(b)) return i.editReply(no(t("Ce fichier n'est pas une sauvegarde d'Azari (un fichier `azari-backup-….json`).", "This file is not an Azari backup.")));
        id = backupStore(b);
      } else if (!id) {
        id = backupList()[0]?.id;
        if (!id) return reply(i, no(t("Aucune sauvegarde. Choisis un `id` ou envoie le `fichier`.", "No backup. Give an `id` or the `fichier`.")));
      }
      const b = backupRead(id);
      if (!backupOk(b)) return (i.deferred ? i.editReply.bind(i) : (x) => reply(i, x))(no(t("Sauvegarde introuvable : choisis-la dans la liste.", "Backup not found.")));
      backupConfirm.set(i.user.id, { id, what, exp: Date.now() + 120_000 });
      const parts = { tout: t("les **salons, rôles** et **toutes les données du bot**", "channels, roles and all the bot's data"), serveur: t("les **salons et rôles** qui manquent (rien n'est supprimé)", "the missing channels and roles"), donnees: t("**toutes les données du bot** (XP, pièces, réglages…) : celles d'aujourd'hui sont remplacées", "all the bot's data") }[what];
      const body = {
        content: t(`⚠️ Remettre la sauvegarde \`${id}\` du <t:${Math.floor(b.at / 1000)}:f> (${b.guild?.name || "?"}) ?\nÇa remet ${parts}.${what !== "serveur" ? "\nLes XP, pièces et réglages actuels seront **remplacés** par ceux de la sauvegarde." : ""}`, `Restore backup \`${id}\`?`),
        components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId("bk:yes").setLabel(t("Oui, remettre", "Yes, restore")).setStyle(ButtonStyle.Success), new ButtonBuilder().setCustomId("bk:no").setLabel(t("Annuler", "Cancel")).setStyle(ButtonStyle.Secondary))],
        allowedMentions: { parse: [] },
      };
      return i.deferred ? i.editReply(body) : i.reply({ ...body, flags: ephemeral });
    }
  };
  async function backupButton(i, kind) {
    const pending = backupConfirm.get(i.user.id);
    backupConfirm.delete(i.user.id);
    if (kind === "no") return i.update({ content: t("Rien n'a été changé.", "Nothing was changed."), components: [] });
    if (!i.memberPermissions?.has?.(P.Administrator)) return reply(i, no(t("Réservé aux administrateurs.", "Admins only.")));
    if (!pending || pending.exp < Date.now()) return i.update({ content: no(t("Cette confirmation a expiré. Refais `/backup charger`.", "This confirmation expired.")), components: [] });
    const b = backupRead(pending.id);
    if (!backupOk(b)) return i.update({ content: no(t("Sauvegarde introuvable.", "Backup not found.")), components: [] });
    await i.update({ content: t("⏳ Je remets la sauvegarde… (ça peut prendre un moment)", "⏳ Restoring…"), components: [] });
    const lines = [];
    if (pending.what !== "serveur") {
      backupRestoreData(b.data);
      lines.push(t(`💾 Données du bot remises : ${Object.keys(db.xp || {}).length} membres avec de l'XP, ${Object.keys(db.coins || {}).length} avec des pièces, tous les réglages.`, "💾 Bot data restored."));
    }
    if (pending.what !== "donnees") {
      const r = await restoreGuild(i.guild, b.server);
      lines.push(t(`🏗️ Serveur : ${r.made} salon(s) et ${r.rolesMade} rôle(s) recréés, rôles redonnés à ${r.given} membre(s)${r.failed ? `, ${r.failed} échec(s)` : ""}.`, `🏗️ Server: ${r.made} channels, ${r.rolesMade} roles made.`));
    }
    console.log(`♻️ /backup charger ${pending.id} (${pending.what}) by ${i.user.username}`);
    return i.editReply({ content: ok(lines.join("\n")) }).catch(() => i.user.send(ok(lines.join("\n"))).catch(() => {}));
  }
  async function backupAutocomplete(i) {
    const q = String(i.options.getFocused?.() || "").toLowerCase();
    return i.respond(backupList().filter((x) => !q || x.id.includes(q) || x.name.toLowerCase().includes(q)).slice(0, 25).map((x) => ({ name: `${new Date(x.at).toLocaleString("fr-FR", { timeZone: "Europe/Paris" })}${x.name ? ` · ${x.name}` : ""} · ${x.channels} salons`.slice(0, 100), value: x.id }))).catch(() => {});
  }

  /* ---------- member backup: people who agree (Discord login, "join servers for you") can be put back on a new server ---------- */
  const MEMBERS_FILE = path.join(process.env.DATA_DIR || __dirname, "members-backup.json");
  // the tokens are stored encrypted, with a key made from the Client Secret (never sent anywhere)
  const mbKey = () => crypto.createHash("sha256").update(`azari-members:${process.env.DISCORD_CLIENT_SECRET || ""}`).digest();
  const mbSeal = (obj) => {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv("aes-256-gcm", mbKey(), iv);
    const data = Buffer.concat([c.update(JSON.stringify(obj), "utf8"), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), data]).toString("base64");
  };
  const mbOpen = (s) => {
    try {
      const b = Buffer.from(String(s), "base64");
      const d = crypto.createDecipheriv("aes-256-gcm", mbKey(), b.subarray(0, 12));
      d.setAuthTag(b.subarray(12, 28));
      return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8"));
    } catch {
      return null;
    }
  };
  let mbStore = null;
  const mbAll = () => {
    if (!mbStore) {
      try {
        mbStore = JSON.parse(fs.readFileSync(MEMBERS_FILE, "utf8")) || {};
      } catch {
        mbStore = {};
      }
    }
    return mbStore;
  };
  const mbSave = () => {
    try {
      fs.writeFileSync(`${MEMBERS_FILE}.tmp`, JSON.stringify(mbStore || {}));
      fs.renameSync(`${MEMBERS_FILE}.tmp`, MEMBERS_FILE);
    } catch (e) {
      console.error("⚠️ Member backup: could not save:", e?.message || e);
    }
  };
  const mbRedirect = () => `${dashBase()}/verify/callback`;
  const mbReady = () => (oauthOn() && dashBase() ? "" : !oauthOn() ? t("il manque la variable **DISCORD_CLIENT_SECRET** (Developer Portal → OAuth2 → Client Secret) dans les variables de l'hébergeur.", "DISCORD_CLIENT_SECRET is missing.") : t("le site du bot n'a pas d'adresse : mets la variable **DASHBOARD_URL**.", "DASHBOARD_URL is missing."));
  const mbPage = (title, msg, good) => `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Azari · Vérification</title><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d0a1a;color:#eeeaff;font:16px/1.6 system-ui,sans-serif;padding:16px}div{max-width:430px;width:100%;background:#161126;border:1px solid #2a2144;border-radius:18px;padding:28px;text-align:center}img{width:64px;height:64px}h1{font-size:22px;margin:10px 0 6px;color:${good ? "#57f287" : "#ff5c7a"}}p{color:#a79fc7;margin:10px 0 0}</style></head><body><div><img src="/img/kz_kazuki.gif" alt=""><h1>${title}</h1><p>${msg}</p></div></body></html>`;
  async function mbToken(body) {
    const r = await fetch("https://discord.com/api/oauth2/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: process.env.CLIENT_ID, client_secret: process.env.DISCORD_CLIENT_SECRET, ...body }), signal: AbortSignal.timeout(10_000) }).then((x) => x.json()).catch(() => null);
    return r?.access_token ? { access: r.access_token, refresh: r.refresh_token, exp: Date.now() + (Number(r.expires_in) || 604800) * 1000 - 60_000, scope: r.scope || "" } : null;
  }
  /* the pages of the verification (no session needed: anyone can agree for themselves) */
  async function mbRequest(req, res, url) {
    if (url.pathname === "/verify") {
      if (mbReady()) return send(res, 503, mbPage("Pas encore prêt", "La vérification n'est pas encore configurée. Préviens le staff."), "text/html; charset=utf-8");
      const state = crypto.randomBytes(16).toString("hex");
      const q = new URLSearchParams({ client_id: process.env.CLIENT_ID, response_type: "code", scope: "identify guilds.join", redirect_uri: mbRedirect(), state, prompt: "consent" });
      return send(res, 302, "", "text/plain", { location: `https://discord.com/oauth2/authorize?${q}`, "set-cookie": `kz_vstate=${state}; HttpOnly; SameSite=Lax; Path=/; Max-Age=600` });
    }
    // /verify/callback
    const code = url.searchParams.get("code") || "";
    const state = url.searchParams.get("state") || "";
    const page = (title, msg, good = false) => send(res, good ? 200 : 400, mbPage(title, msg, good), "text/html; charset=utf-8");
    if (url.searchParams.get("error")) return page("Annulé", "Tu n'as pas donné ton accord : rien n'a été enregistré.");
    if (!code || !state || state !== cookieOf(req).kz_vstate) return page("Lien expiré", "Recommence en cliquant sur le bouton dans le serveur.");
    const tok = await mbToken({ grant_type: "authorization_code", code, redirect_uri: mbRedirect() });
    if (!tok || !/guilds\.join/.test(tok.scope)) return page("Échec", "Discord n'a pas validé la vérification. Réessaie dans un instant.");
    const me = await fetch("https://discord.com/api/users/@me", { headers: { authorization: `Bearer ${tok.access}` }, signal: AbortSignal.timeout(10_000) }).then((r) => r.json()).catch(() => null);
    if (!me?.id) return page("Échec", "Impossible de lire ton compte. Réessaie.");
    mbAll()[me.id] = { t: mbSeal(tok), at: Date.now(), name: String(me.username || "").slice(0, 40) };
    mbSave();
    // the verified role on the server
    const cfg = db.cfg.memberBackup;
    for (const guild of client?.guilds?.cache?.values?.() || []) {
      if (!cfg.roleId || !guild.roles.cache.get(cfg.roleId)) continue;
      const m = await guild.members.fetch(me.id).catch(() => null);
      await m?.roles?.add?.(cfg.roleId, "member backup: verified").catch(() => {});
    }
    console.log(`🔐 Member backup: ${me.username} verified (${Object.keys(mbAll()).length} in total)`);
    return send(res, 303, "", "text/plain", { location: "/verify/ok", "set-cookie": "kz_vstate=; Path=/; Max-Age=0" });
  }
  /* a fresh access token for one member (refreshed when it is too old) */
  async function mbAccess(id) {
    const e = mbAll()[id];
    let tok = e && mbOpen(e.t);
    if (!tok) return null;
    if (tok.exp < Date.now()) {
      tok = await mbToken({ grant_type: "refresh_token", refresh_token: tok.refresh });
      if (!tok) {
        delete mbAll()[id]; // they removed the app from their account: forgotten
        return null;
      }
      e.t = mbSeal(tok);
    }
    return tok.access;
  }
  function mbPanel() {
    const cfg = db.cfg.memberBackup;
    const e = embed(0x5865f2).setTitle(cfg.title || t("🗄️  Vérification pour la backup", "🗄️  Backup verification")).setDescription(cfg.text || t("Si le serveur saute ou se fait bannir, tu seras **automatiquement rajouté** au nouveau serveur !\n\nClique sur le bouton, puis sur **Autoriser**. Le bot ne demande que ton pseudo et la permission de te rajouter à un serveur : ni e-mail, ni la liste de tes serveurs.", "If the server is deleted, you will be added back automatically."));
    return { embeds: [e], components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(`${dashBase()}/verify`).setLabel("Backup").setEmoji("🗄️"))] };
  }
  /* everyone who agreed is put on this server, slowly (Discord's limits are followed by discord.js) */
  let mbPulling = false;
  async function mbPull(guild, progress) {
    if (mbPulling) return null;
    mbPulling = true;
    const r = { added: 0, already: 0, failed: 0, gone: 0 };
    try {
      const ids = Object.keys(mbAll());
      for (const [k, id] of ids.entries()) {
        const access = await mbAccess(id);
        if (!access) {
          r.gone++;
          continue;
        }
        try {
          const res = await client.rest.put(`/guilds/${guild.id}/members/${id}`, { body: { access_token: access } });
          if (res?.user) r.added++;
          else r.already++; // 204: already a member
        } catch (e) {
          r.failed++;
          if (e?.code === 30001) break; // the server is full (100 servers per account or 250 000 members)
        }
        if (k % 10 === 9) await progress?.(r, k + 1, ids.length);
      }
      mbSave();
    } finally {
      mbPulling = false;
    }
    return r;
  }
  H.backup_membres = async (i, sub) => {
    const cfg = db.cfg.memberBackup;
    if (sub === "membres-panel") {
      const missing = mbReady();
      if (missing) return reply(i, no(t(`Pas encore prêt : ${missing}`, `Not ready: ${missing}`)));
      const role = i.options.getRole("role");
      if (role) cfg.roleId = role.id;
      for (const [opt, key] of [["titre", "title"], ["texte", "text"]]) {
        const v = i.options.getString(opt);
        if (v !== null) cfg[key] = v === "-" ? "" : v.replace(/\\n/g, "\n").slice(0, key === "text" ? 2000 : 200);
      }
      save(true);
      const channel = i.options.getChannel("salon") || i.channel;
      const m = await Promise.resolve(channel?.send?.(mbPanel())).catch(() => null);
      return reply(i, m ? ok(t(`Panel posté dans ${channel}.\n⚠️ Dans le **Developer Portal** → ton bot → **OAuth2** → **Redirects**, ajoute ce lien :\n\`${mbRedirect()}\``, `Panel posted. Add this redirect in the Developer Portal: ${mbRedirect()}`)) : no(t("Je n'ai pas pu poster dans ce salon.", "I could not post in this channel.")));
    }
    if (sub === "membres-stats") {
      const all = mbAll();
      const n = Object.keys(all).length;
      const here = [...(i.guild.members?.cache?.keys?.() || [])].filter((id) => all[id]).length;
      return reply(i, ok(t(`🗄️ **${n}** membre(s) ont validé la backup (dont **${here}** sur ce serveur).`, `🗄️ ${n} member(s) verified.`)));
    }
    if (sub === "membres-ajouter") {
      const n = Object.keys(mbAll()).length;
      if (!n) return reply(i, no(t("Personne n'a encore validé la backup.", "Nobody verified yet.")));
      if (!i.guild.members?.me?.permissions?.has?.(P.CreateInstantInvite)) return reply(i, no(t("Il me faut la permission **Créer une invitation** sur ce serveur pour y ajouter des membres.", "I need the Create Invite permission.")));
      await i.deferReply({ flags: ephemeral });
      await i.editReply(t(`⏳ J'ajoute **${n}** membre(s) à **${i.guild.name}**… ça peut prendre plusieurs minutes.`, `⏳ Adding ${n} member(s)…`));
      const r = await mbPull(i.guild, (x, done, total) => i.editReply(t(`⏳ ${done}/${total} · ✅ ${x.added} ajouté(s) · déjà là : ${x.already}`, `⏳ ${done}/${total}`)).catch(() => {}));
      if (!r) return i.editReply(no(t("Un ajout est déjà en cours.", "Already running.")));
      console.log(`🗄️ Member backup pulled into ${i.guild.name}: ${r.added} added, ${r.already} already, ${r.failed} failed, ${r.gone} gone`);
      return i.editReply(ok(t(`Terminé sur **${i.guild.name}** : ✅ **${r.added}** ajouté(s), ${r.already} déjà là${r.failed ? `, ${r.failed} échec(s) (bannis ou trop de serveurs)` : ""}${r.gone ? `, ${r.gone} ont retiré leur accord` : ""}.`, `Done: ${r.added} added.`))).catch(() => i.user.send(`✅ ${r.added}`).catch(() => {}));
    }
  };

  /* ---------- /casino: an access button (role "Accès Casino"), its own category, and games played with the server's coins (no real money) ---------- */
  const CS = () => db.cfg.casino;
  const CASINO_CHANNELS = () => [
    ["rules", t("📜・règles-casino", "📜・casino-rules"), true],
    ["games", t("🎰・jeux", "🎰・games"), false],
    ["wins", t("🏆・gros-gains", "🏆・big-wins"), true],
    ["chat", t("💬・casino-chat", "💬・casino-chat"), false],
  ];
  function casinoPanelBody() {
    const e = embed(0xf1c40f)
      .setTitle(t("🎰  CASINO AZARI", "🎰  AZARI CASINO"))
      .setDescription(t("Clique sur le bouton pour **entrer au casino** : tu reçois le rôle **Accès Casino** et les salons du casino apparaissent.\n\n🎰 Slots · 🃏 Blackjack · 💣 Mines · 🔼🔽 Plus ou moins · 🎡 Roue · 🎯 Roulette · 🎲 Dés · 🪙 Pile ou face · ⚔️ Duels\n\nOn joue avec les **pièces du serveur** (`/coins`), jamais avec de l'argent réel.\nReclique pour sortir du casino.", "Press the button to enter the casino: you get the Casino Access role and the casino channels appear."));
    return { embeds: [e], components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId("cs:enter").setLabel(t("Entrer au casino", "Enter the casino")).setEmoji("🎰").setStyle(ButtonStyle.Success))] };
  }
  async function casinoEnter(i) {
    const role = CS().roleId && i.guild.roles.cache.get(CS().roleId);
    if (!role) return reply(i, no(t("Le casino n'est pas installé. Préviens le staff (`/casino setup`).", "The casino is not set up.")));
    if (i.member.roles.cache.has(role.id)) {
      await i.member.roles.remove(role.id, "casino: left").catch(() => {});
      return reply(i, ok(t("🚪 Tu es sorti du casino. Reclique pour revenir.", "🚪 You left the casino.")));
    }
    if (!(await Promise.resolve(i.member.roles.add(role.id, "casino: entered")).then(() => true).catch(() => false))) return reply(i, no(t("Je n'ai pas pu te donner le rôle (mon rôle doit être au-dessus de « Accès Casino »).", "I could not give you the role.")));
    const games = CS().channels.games;
    return reply(i, ok(t(`🎰 Bienvenue au casino ! ${games ? `Joue dans <#${games}> avec \`/casino\`.` : ""} Tu as **${fmtCoins(coinsOf(i.user.id))}**.`, "🎰 Welcome to the casino!")));
  }
  /* a game can be played by the people who have the role, in the casino's channels */
  function casinoGate(i, bet) {
    const cfg = CS();
    if (!cfg.roleId) return t("Le casino n'est pas installé (`/casino setup`).", "The casino is not set up.");
    if (!i.member.roles.cache.has(cfg.roleId)) return t("Entre d'abord au casino avec le bouton 🎰 du panel.", "Enter the casino first with the 🎰 button.");
    if (cfg.categoryId && i.channel?.parentId !== cfg.categoryId) return t(`On joue seulement dans les salons du casino${cfg.channels.games ? ` (<#${cfg.channels.games}>)` : ""}.`, "Play in the casino channels only.");
    if (bet < cfg.minBet || bet > cfg.maxBet) return t(`La mise doit être entre **${fmtCoins(cfg.minBet)}** et **${fmtCoins(cfg.maxBet)}**.`, `The bet must be between ${cfg.minBet} and ${cfg.maxBet}.`);
    if (coinsOf(i.user.id) < bet) return t(`Tu n'as que **${fmtCoins(coinsOf(i.user.id))}**. Gagne des pièces en parlant ou avec \`/coins daily\`.`, "Not enough coins.");
    return "";
  }
  const csPick = (weights) => {
    let r = Math.random() * weights.reduce((a, [, w]) => a + w, 0);
    for (const [v, w] of weights) if ((r -= w) < 0) return v;
    return weights[0][0];
  };
  const CS_SLOTS = [["🍒", 30, 5], ["🍋", 25, 8], ["🔔", 20, 10], ["⭐", 13, 15], ["💎", 8, 25], ["7️⃣", 4, 50]];
  const CS_RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
  function casinoPlay(game, opts) {
    if (game === "slots") {
      const reels = [0, 1, 2].map(() => csPick(CS_SLOTS.map(([s, w]) => [s, w])));
      const three = reels[0] === reels[1] && reels[1] === reels[2];
      const two = !three && (reels[0] === reels[1] || reels[1] === reels[2] || reels[0] === reels[2]);
      const mult = three ? CS_SLOTS.find(([s]) => s === reels[0])[2] : two ? 1.2 : 0;
      return { mult, show: `**[ ${reels.join(" | ")} ]**`, line: three ? t(`TRIPLE ${reels[0]} ! ×${mult}`, `TRIPLE ×${mult}`) : two ? t("Une paire : ×1,2", "A pair: ×1.2") : t("Rien cette fois…", "Nothing this time…") };
    }
    if (game === "pileouface") {
      const side = Math.random() < 0.48 ? opts.choix : opts.choix === "pile" ? "face" : "pile";
      const win = side === opts.choix;
      return { mult: win ? 2 : 0, show: `🪙 **${side.toUpperCase()}**`, line: win ? t("Gagné ! ×2", "Won! ×2") : t("Perdu…", "Lost…") };
    }
    if (game === "des") {
      const me = 1 + Math.floor(Math.random() * 6), bot = 1 + Math.floor(Math.random() * 6);
      const mult = me > bot ? 2 : me === bot ? 1 : 0;
      return { mult, show: t(`🎲 Toi **${me}**  ·  🎲 Casino **${bot}**`, `🎲 You ${me} · Casino ${bot}`), line: mult === 2 ? t("Gagné ! ×2", "Won! ×2") : mult === 1 ? t("Égalité : mise rendue", "Tie: bet back") : t("Perdu…", "Lost…") };
    }
    // roulette
    const n = Math.floor(Math.random() * 37);
    const colour = n === 0 ? "🟢" : CS_RED.has(n) ? "🔴" : "⚫";
    const p = opts.pari;
    const win = p === "numero" ? n === opts.numero : n !== 0 && ((p === "rouge" && CS_RED.has(n)) || (p === "noir" && !CS_RED.has(n)) || (p === "pair" && n % 2 === 0) || (p === "impair" && n % 2 === 1));
    const mult = win ? (p === "numero" ? 36 : 2) : 0;
    return { mult, show: `🎡 ${colour} **${n}**`, line: win ? t(`Gagné ! ×${mult}`, `Won! ×${mult}`) : t("Perdu…", "Lost…") };
  }
  const CS_GAME_NAMES = { slots: t("🎰 Machine à sous", "🎰 Slots"), pileouface: t("🪙 Pile ou face", "🪙 Heads or tails"), des: t("🎲 Dés", "🎲 Dice"), roulette: t("🎡 Roulette", "🎡 Roulette") };
  async function makeCasino(guild) {
    const cfg = CS();
    let role = cfg.roleId && (await Promise.resolve(guild.roles.fetch?.(cfg.roleId)).catch(() => null));
    if (!role) role = await guild.roles.create({ name: "🎰 Accès Casino", colors: { primaryColor: 0xf1c40f }, reason: "casino" }).catch(() => null);
    if (!role) return { error: t("Je n'ai pas pu créer le rôle (il me faut « Gérer les rôles »).", "I could not make the role.") };
    cfg.roleId = role.id;
    const me = guild.members?.me?.id;
    const hidden = [{ id: guild.id, deny: [P.ViewChannel] }, { id: role.id, allow: [P.ViewChannel, P.ReadMessageHistory] }, ...(me ? [{ id: me, allow: [P.ViewChannel, P.SendMessages, P.EmbedLinks, P.ManageChannels] }] : [])];
    let cat = cfg.categoryId && guild.channels.cache.get(cfg.categoryId);
    if (!cat) cat = await guild.channels.create({ name: t("🎰 CASINO", "🎰 CASINO"), type: ChannelType.GuildCategory, permissionOverwrites: hidden, reason: "casino" }).catch(() => null);
    if (!cat) return { error: t("Je n'ai pas pu créer la catégorie (il me faut « Gérer les salons »).", "I could not make the category.") };
    cfg.categoryId = cat.id;
    let made = 0;
    for (const [key, name, readOnly] of CASINO_CHANNELS()) {
      if (cfg.channels[key] && guild.channels.cache.get(cfg.channels[key])) continue;
      const ow = hidden.map((o) => (o.id === role.id ? { id: role.id, allow: readOnly ? [P.ViewChannel, P.ReadMessageHistory] : [P.ViewChannel, P.ReadMessageHistory, P.SendMessages], deny: readOnly ? [P.SendMessages] : [] } : o));
      const ch = await guild.channels.create({ name, type: ChannelType.GuildText, parent: cat.id, permissionOverwrites: ow, reason: "casino" }).catch(() => null);
      if (!ch) continue;
      cfg.channels[key] = ch.id;
      made++;
      if (key === "rules")
        await ch
          .send({ embeds: [embed(0xf1c40f).setTitle(t("📜  Règles du casino", "📜  Casino rules")).setDescription(t(`• On joue avec les **pièces du serveur** (\`/coins\`), **jamais d'argent réel**.\n• Mise entre **${fmtCoins(cfg.minBet)}** et **${fmtCoins(cfg.maxBet)}**.\n• Les jeux : \`/casino slots\`, \`blackjack\`, \`mines\`, \`plusoumoins\`, \`roue\`, \`roulette\`, \`des\`, \`pileouface\`, et \`duel\` contre un membre.\n• Les gros gains (×5 et plus) sont affichés dans <#${cfg.channels.wins || ch.id}>.\n• Joue pour le fun : si tu perds tout, \`/coins daily\` t'en redonne.`, "Play with the server's coins only, never real money."))] })
          .catch(() => {});
    }
    save(true);
    return { role, cat, made };
  }
  /* ---------- more casino games: blackjack, mines, higher or lower, the wheel, and duels between members ---------- */
  const csGames = new Map(); // game id -> the game being played (in memory: a game lasts a few minutes)
  const CS_EDGE = 0.97; // the casino keeps 3 %
  const csId = () => Math.random().toString(36).slice(2, 9);
  const csWin = async (i, game, gain, mult) => {
    const cfg = CS();
    if (mult >= 5 && cfg.channels.wins) {
      const ch = await Promise.resolve(i.guild.channels.fetch?.(cfg.channels.wins)).catch(() => null);
      ch?.send?.({ embeds: [embed(0xf1c40f).setDescription(t(`🏆 ${i.user} vient de gagner **${fmtCoins(gain)}** au ${game} (×${mult.toFixed(2).replace(/\.00$/, "")}) !`, `🏆 ${i.user} won ${gain}!`))], allowedMentions: { parse: [] } }).catch(() => {});
    }
  };
  const csFoot = (bet, uid) => t(`Mise : ${bet} · Solde : ${coinsOf(uid)} pièces`, `Bet: ${bet} · Balance: ${coinsOf(uid)}`);
  const csEnd = (g) => {
    clearTimeout(g.timer);
    csGames.delete(g.id);
  };
  /* a game left alone is finished for the player after 2 minutes (as if they stopped there) */
  const csArm = (g, onIdle) => {
    clearTimeout(g.timer);
    g.timer = setTimeout(() => onIdle().catch?.(() => {}), 120_000);
    g.timer.unref?.();
  };
  /* ---- blackjack ---- */
  const CARD = () => {
    const r = 1 + Math.floor(Math.random() * 13);
    return { r, s: "♠♥♦♣"[Math.floor(Math.random() * 4)] };
  };
  const cardTxt = (c) => `\`${{ 1: "A", 11: "J", 12: "Q", 13: "K" }[c.r] || c.r}${c.s}\``;
  const handVal = (h) => {
    let v = 0, aces = 0;
    for (const c of h) {
      if (c.r === 1) {
        aces++;
        v += 11;
      } else v += Math.min(10, c.r);
    }
    while (v > 21 && aces--) v -= 10;
    return v;
  };
  function bjBody(g, over = "", mult = null) {
    const hide = !over;
    const dealer = hide ? `${cardTxt(g.dealer[0])} \`??\`` : g.dealer.map(cardTxt).join(" ");
    const e = embed(over ? (mult > 1 ? 0x57f287 : mult === 1 ? 0xf1c40f : 0xed4245) : 0x2b2d31)
      .setTitle(t("🃏  Blackjack", "🃏  Blackjack"))
      .addFields({ name: t(`Toi · ${handVal(g.hand)}`, `You · ${handVal(g.hand)}`), value: g.hand.map(cardTxt).join(" "), inline: true }, { name: t(`Casino · ${hide ? "?" : handVal(g.dealer)}`, `Casino · ${hide ? "?" : handVal(g.dealer)}`), value: dealer, inline: true })
      .setFooter({ text: csFoot(g.bet, g.user) });
    if (over) e.setDescription(`**${over}**${mult !== null ? `\n${mult > 1 ? `+${fmtCoins(Math.floor(g.bet * mult) - g.bet)}` : mult === 1 ? t("Mise rendue", "Bet back") : `−${fmtCoins(g.bet)}`}` : ""}`);
    const rows = over
      ? []
      : [
          new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`cg:bj:hit:${g.id}`).setLabel(t("Tirer", "Hit")).setEmoji("➕").setStyle(ButtonStyle.Primary),
            new ButtonBuilder().setCustomId(`cg:bj:stand:${g.id}`).setLabel(t("Rester", "Stand")).setEmoji("✋").setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(`cg:bj:double:${g.id}`).setLabel(t("Doubler", "Double")).setEmoji("💰").setStyle(ButtonStyle.Success).setDisabled(g.hand.length !== 2 || coinsOf(g.user) < g.bet)
          ),
        ];
    return { embeds: [e], components: rows };
  }
  async function bjFinish(g, i) {
    csEnd(g);
    while (handVal(g.dealer) < 17) g.dealer.push(CARD());
    const me = handVal(g.hand), them = handVal(g.dealer);
    const natural = g.hand.length === 2 && me === 21;
    let mult, line;
    if (me > 21) [mult, line] = [0, t("Tu dépasses 21…", "Bust…")];
    else if (them > 21) [mult, line] = [natural ? 2.5 : 2, t("Le casino dépasse 21 : gagné !", "The casino busts: you win!")];
    else if (me > them) [mult, line] = [natural ? 2.5 : 2, natural ? t("BLACKJACK !", "BLACKJACK!") : t("Gagné !", "You win!")];
    else if (me === them) [mult, line] = [1, t("Égalité", "Push")];
    else [mult, line] = [0, t("Le casino gagne…", "The casino wins…")];
    const gain = Math.floor(g.bet * mult);
    if (gain) addCoins(g.user, gain);
    const body = bjBody(g, line, mult);
    if (i) await i.update(body).catch(() => {});
    else await g.msg?.edit?.(body).catch(() => {});
    if (i) await csWin(i, "blackjack", gain, mult);
  }
  /* ---- mines ---- */
  const MINE_CELLS = 20;
  const minesMult = (mines, found) => {
    let m = 1;
    for (let k = 0; k < found; k++) m *= (MINE_CELLS - k) / (MINE_CELLS - mines - k);
    return found ? m * CS_EDGE : 1;
  };
  function minesBody(g, over = "") {
    const mult = minesMult(g.mines, g.open.size);
    const e = embed(over ? (g.boom ? 0xed4245 : 0x57f287) : 0x2b2d31)
      .setTitle(t(`💣  Mines · ${g.mines} mine(s)`, `💣  Mines · ${g.mines} mine(s)`))
      .setDescription(over ? `**${over}**` : t(`Ouvre des cases sans tomber sur une mine.\nGain actuel : **×${mult.toFixed(2)}** = **${fmtCoins(Math.floor(g.bet * mult))}** · prochaine case : ×${minesMult(g.mines, g.open.size + 1).toFixed(2)}`, `Open cells without hitting a mine. Now ×${mult.toFixed(2)}`))
      .setFooter({ text: csFoot(g.bet, g.user) });
    const rows = [];
    for (let r = 0; r < 4; r++) {
      const row = new ActionRowBuilder();
      for (let c = 0; c < 5; c++) {
        const k = r * 5 + c;
        const shown = g.open.has(k) || over;
        const isMine = g.bombs.has(k);
        row.addComponents(new ButtonBuilder().setCustomId(`cg:mn:${k}:${g.id}`).setEmoji(shown ? (isMine ? (g.boom === k ? "💥" : "💣") : "💎") : "⬛").setStyle(shown ? (isMine ? ButtonStyle.Danger : ButtonStyle.Success) : ButtonStyle.Secondary).setDisabled(Boolean(over) || g.open.has(k)));
      }
      rows.push(row);
    }
    if (!over) rows.push(new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`cg:mn:cash:${g.id}`).setLabel(t(`Encaisser ${fmtCoins(Math.floor(g.bet * mult))}`, `Cash out ${Math.floor(g.bet * mult)}`)).setEmoji("💰").setStyle(ButtonStyle.Success).setDisabled(!g.open.size)));
    return { embeds: [e], components: rows };
  }
  async function minesCash(g, i) {
    csEnd(g);
    const mult = minesMult(g.mines, g.open.size);
    const gain = Math.floor(g.bet * mult);
    addCoins(g.user, gain);
    const body = minesBody(g, t(`Encaissé : ×${mult.toFixed(2)} → +${fmtCoins(gain - g.bet)}`, `Cashed out ×${mult.toFixed(2)}`));
    if (i) await i.update(body).catch(() => {});
    else await g.msg?.edit?.(body).catch(() => {});
    if (i) await csWin(i, "mines", gain, mult);
  }
  /* ---- higher or lower ---- */
  const hlMult = (card, up) => {
    const win = up ? 13 - card : card - 1; // the same card loses
    return win > 0 ? (13 / win) * CS_EDGE : 0;
  };
  function hlBody(g, over = "") {
    const e = embed(over ? (g.lost ? 0xed4245 : 0x57f287) : 0x2b2d31)
      .setTitle(t("🔼🔽  Plus ou moins", "🔼🔽  Higher or lower"))
      .setDescription(`${t("Carte", "Card")} : **${cardTxt({ r: g.card, s: g.suit })}**${g.trail.length ? `\n-# ${g.trail.map((r) => cardTxt({ r, s: "·" })).join(" → ")}` : ""}\n\n${over ? `**${over}**` : t(`Gain actuel : **×${g.mult.toFixed(2)}** = **${fmtCoins(Math.floor(g.bet * g.mult))}**`, `Now ×${g.mult.toFixed(2)}`)}`)
      .setFooter({ text: csFoot(g.bet, g.user) });
    const up = hlMult(g.card, true), down = hlMult(g.card, false);
    const rows = over
      ? []
      : [
          new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`cg:hl:up:${g.id}`).setLabel(t(`Plus haut ×${up.toFixed(2)}`, `Higher ×${up.toFixed(2)}`)).setEmoji("🔼").setStyle(ButtonStyle.Primary).setDisabled(!up),
            new ButtonBuilder().setCustomId(`cg:hl:down:${g.id}`).setLabel(t(`Plus bas ×${down.toFixed(2)}`, `Lower ×${down.toFixed(2)}`)).setEmoji("🔽").setStyle(ButtonStyle.Primary).setDisabled(!down),
            new ButtonBuilder().setCustomId(`cg:hl:cash:${g.id}`).setLabel(t("Encaisser", "Cash out")).setEmoji("💰").setStyle(ButtonStyle.Success).setDisabled(g.mult <= 1)
          ),
        ];
    return { embeds: [e], components: rows };
  }
  async function hlCash(g, i) {
    csEnd(g);
    const gain = Math.floor(g.bet * g.mult);
    addCoins(g.user, gain);
    const body = hlBody(g, t(`Encaissé : ×${g.mult.toFixed(2)} → +${fmtCoins(gain - g.bet)}`, `Cashed out ×${g.mult.toFixed(2)}`));
    if (i) await i.update(body).catch(() => {});
    else await g.msg?.edit?.(body).catch(() => {});
    if (i) await csWin(i, "plus ou moins", gain, g.mult);
  }
  /* ---- the wheel ---- */
  const WHEEL = [0, 1.5, 0, 2, 0.5, 0, 1.2, 0, 3, 0.5, 0, 1.5, 0, 0.5, 0.5, 1.2, 1.2, 0, 5, 0.5]; // 20 slices, about 0.96 back on average
  /* the buttons of every new game */
  async function csButton(i, game, action, id) {
    if (game === "duel") return duelButton(i, action, id);
    const g = csGames.get(id);
    if (!g) return i.update({ components: [] }).catch(() => reply(i, no(t("Cette partie est terminée.", "This game is over."))));
    if (g.user !== i.user.id) return reply(i, no(t("Ce n'est pas ta partie : lance la tienne avec `/casino`.", "This is not your game.")));
    if (game === "bj") {
      if (action === "double") {
        if (g.hand.length !== 2 || coinsOf(g.user) < g.bet) return reply(i, no(t("Tu ne peux plus doubler.", "You cannot double any more.")));
        addCoins(g.user, -g.bet);
        g.bet *= 2;
        g.hand.push(CARD());
        return bjFinish(g, i);
      }
      if (action === "hit") {
        g.hand.push(CARD());
        if (handVal(g.hand) >= 21) return bjFinish(g, i);
        csArm(g, () => bjFinish(g, null));
        return i.update(bjBody(g));
      }
      return bjFinish(g, i);
    }
    if (game === "mn") {
      if (action === "cash") return g.open.size ? minesCash(g, i) : reply(i, no(t("Ouvre au moins une case.", "Open at least one cell.")));
      const k = Number(action);
      if (g.bombs.has(k)) {
        csEnd(g);
        g.boom = k;
        return i.update(minesBody(g, t(`💥 BOUM ! Tu perds ${fmtCoins(g.bet)}`, `💥 BOOM! You lose ${g.bet}`)));
      }
      g.open.add(k);
      if (g.open.size === MINE_CELLS - g.mines) return minesCash(g, i); // every safe cell found
      csArm(g, () => minesCash(g, null));
      return i.update(minesBody(g));
    }
    if (game === "hl") {
      if (action === "cash") return hlCash(g, i);
      const next = 1 + Math.floor(Math.random() * 13);
      const up = action === "up";
      const m = hlMult(g.card, up);
      g.trail.push(g.card);
      const ok = up ? next > g.card : next < g.card;
      g.card = next;
      g.suit = "♠♥♦♣"[Math.floor(Math.random() * 4)];
      if (!ok) {
        csEnd(g);
        g.lost = true;
        return i.update(hlBody(g, t(`Raté ! Tu perds ${fmtCoins(g.bet)}`, `Missed! You lose ${g.bet}`)));
      }
      g.mult *= m;
      if (g.trail.length >= 10) return hlCash(g, i); // 10 in a row: the casino pays
      csArm(g, () => hlCash(g, null));
      return i.update(hlBody(g));
    }
  }
  /* ---- duel: two members, one coin, the winner takes everything (the casino takes nothing) ---- */
  async function duelButton(i, action, id) {
    const d = csGames.get(id);
    if (!d) return i.update({ components: [] }).catch(() => reply(i, no(t("Ce duel n'existe plus.", "This duel is gone."))));
    if (action === "no") {
      if (i.user.id !== d.to && i.user.id !== d.from) return reply(i, no(t("Ce duel ne te concerne pas.", "Not your duel.")));
      csEnd(d);
      return i.update({ content: t(`❌ Duel annulé par ${i.user}.`, `❌ Duel cancelled by ${i.user}.`), embeds: [], components: [], allowedMentions: { parse: [] } });
    }
    if (i.user.id !== d.to) return reply(i, no(t("Seule la personne défiée peut accepter.", "Only the challenged member can accept.")));
    if (!i.member.roles.cache.has(CS().roleId)) return reply(i, no(t("Entre d'abord au casino avec le bouton 🎰 du panel.", "Enter the casino first.")));
    if (coinsOf(d.to) < d.bet) return reply(i, no(t(`Il te faut ${fmtCoins(d.bet)}.`, `You need ${d.bet}.`)));
    if (coinsOf(d.from) < d.bet) {
      csEnd(d);
      return i.update({ content: t("❌ Le lanceur du duel n'a plus assez de pièces.", "❌ The challenger lacks coins."), embeds: [], components: [] });
    }
    csEnd(d);
    addCoins(d.from, -d.bet);
    addCoins(d.to, -d.bet);
    const win = Math.random() < 0.5 ? d.from : d.to;
    addCoins(win, d.bet * 2);
    const e = embed(0xf1c40f)
      .setTitle(t("⚔️  Duel", "⚔️  Duel"))
      .setDescription(t(`<@${d.from}> 🆚 <@${d.to}> · ${fmtCoins(d.bet)} chacun\n\n🪙 La pièce tourne… **<@${win}> gagne ${fmtCoins(d.bet * 2)}** !`, `<@${win}> wins ${d.bet * 2}!`));
    return i.update({ content: "", embeds: [e], components: [], allowedMentions: { parse: [] } });
  }
  /* the new games, started from /casino */
  async function csStart(i, sub, bet) {
    const uid = i.user.id;
    if (sub === "roue") {
      addCoins(uid, -bet);
      const k = Math.floor(Math.random() * WHEEL.length);
      const mult = WHEEL[k];
      const gain = Math.floor(bet * mult);
      if (gain) addCoins(uid, gain);
      const strip = (c) => [-2, -1, 0, 1, 2].map((d) => WHEEL[(c + d + WHEEL.length) % WHEEL.length]).map((m, j) => (j === 2 ? `**[×${m}]**` : `×${m}`)).join("  ");
      await i.reply({ embeds: [embed(0x2b2d31).setTitle(t("🎡  Roue de la fortune", "🎡  Wheel of fortune")).setDescription(`⏳ ${strip(Math.floor(Math.random() * WHEEL.length))}`)] });
      await new Promise((r) => setTimeout(r, 1200));
      const e = embed(mult > 1 ? 0x57f287 : mult === 1 ? 0xf1c40f : 0xed4245)
        .setTitle(t("🎡  Roue de la fortune", "🎡  Wheel of fortune"))
        .setDescription(`🔻\n${strip(k)}\n\n${mult ? t(`**×${mult}** → ${gain - bet >= 0 ? "+" : "−"}${fmtCoins(Math.abs(gain - bet))}`, `×${mult}`) : t(`**×0** → −${fmtCoins(bet)}`, "×0")}`)
        .setFooter({ text: csFoot(bet, uid) });
      await i.editReply({ embeds: [e] }).catch(() => {});
      return csWin(i, "roue de la fortune", gain, mult);
    }
    if (sub === "duel") {
      const to = i.options.getUser("adversaire");
      if (!to || to.bot || to.id === uid) return reply(i, no(t("Choisis un autre membre.", "Pick another member.")));
      if (coinsOf(to.id) < bet) return reply(i, no(t(`<@${to.id}> n'a pas ${fmtCoins(bet)}.`, `${to} lacks ${bet}.`)));
      const d = { id: csId(), from: uid, to: to.id, bet };
      csGames.set(d.id, d);
      csArm(d, async () => csEnd(d));
      return i.reply({
        content: `<@${to.id}>`,
        embeds: [embed(0xf1c40f).setTitle(t("⚔️  Défi en duel", "⚔️  Duel challenge")).setDescription(t(`${i.user} te défie à pile ou face pour **${fmtCoins(bet)}** chacun.\nLe gagnant prend **${fmtCoins(bet * 2)}** !`, `${i.user} challenges you for ${bet} each.`)).setFooter({ text: t("Expire dans 2 minutes", "Expires in 2 minutes") })],
        components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`cg:duel:yes:${d.id}`).setLabel(t("Accepter", "Accept")).setEmoji("⚔️").setStyle(ButtonStyle.Success), new ButtonBuilder().setCustomId(`cg:duel:no:${d.id}`).setLabel(t("Refuser", "Decline")).setStyle(ButtonStyle.Danger))],
        allowedMentions: { users: [to.id] },
      });
    }
    addCoins(uid, -bet);
    const g = { id: csId(), user: uid, bet };
    csGames.set(g.id, g);
    let body;
    if (sub === "blackjack") {
      Object.assign(g, { hand: [CARD(), CARD()], dealer: [CARD(), CARD()] });
      if (handVal(g.hand) === 21) {
        await i.reply(bjBody(g));
        g.msg = await i.fetchReply?.().catch(() => null);
        return bjFinish(g, null);
      }
      csArm(g, () => bjFinish(g, null));
      body = bjBody(g);
    } else if (sub === "mines") {
      const n = i.options.getInteger("mines") || 3;
      const bombs = new Set();
      while (bombs.size < n) bombs.add(Math.floor(Math.random() * MINE_CELLS));
      Object.assign(g, { mines: n, bombs, open: new Set() });
      csArm(g, () => (g.open.size ? minesCash(g, null) : Promise.resolve(addCoins(uid, g.bet), csEnd(g))));
      body = minesBody(g);
    } else {
      Object.assign(g, { card: 1 + Math.floor(Math.random() * 13), suit: "♠♥♦♣"[Math.floor(Math.random() * 4)], mult: 1, trail: [] });
      csArm(g, () => hlCash(g, null));
      body = hlBody(g);
    }
    await i.reply(body);
    g.msg = await Promise.resolve(i.fetchReply?.()).catch(() => null);
  }

  H.casino = async (i) => {
    const sub = i.options.getSubcommand();
    const cfg = CS();
    if (["setup", "panel", "reglages"].includes(sub)) {
      if (need_perm(i, P.ManageGuild)) return;
      if (sub === "reglages") {
        const min = i.options.getInteger("mise_min"), max = i.options.getInteger("mise_max");
        if (min !== null) cfg.minBet = min;
        if (max !== null) cfg.maxBet = max;
        if (cfg.maxBet < cfg.minBet) cfg.maxBet = cfg.minBet;
        save(true);
        return reply(i, ok(t(`Mises : de **${fmtCoins(cfg.minBet)}** à **${fmtCoins(cfg.maxBet)}**.`, `Bets: ${cfg.minBet} to ${cfg.maxBet}.`)));
      }
      await i.deferReply({ flags: ephemeral });
      let note = "";
      if (sub === "setup") {
        const r = await makeCasino(i.guild);
        if (r.error) return i.editReply(no(r.error));
        note = t(`Rôle ${r.role}, catégorie **${r.cat.name}** et ${r.made} salon(s) créés (visibles seulement avec le rôle).\n`, `Role, category and ${r.made} channel(s) made.\n`);
      }
      if (!cfg.roleId) return i.editReply(no(t("Fais d'abord `/casino setup`.", "Use `/casino setup` first.")));
      const channel = i.options.getChannel("salon") || i.channel;
      const m = await Promise.resolve(channel?.send?.(casinoPanelBody())).catch(() => null);
      return i.editReply({ content: m ? ok(`${note}${t(`Panel posté dans ${channel} : en cliquant, les membres reçoivent le rôle et voient le casino.`, `Panel posted in ${channel}.`)}`) : no(`${note}${t("Je n'ai pas pu poster le panel dans ce salon.", "I could not post the panel.")}`), allowedMentions: { parse: [] } });
    }
    // the games
    const bet = i.options.getInteger("mise");
    const gate = casinoGate(i, bet);
    if (gate) return reply(i, no(gate));
    if (["blackjack", "mines", "plusoumoins", "roue", "duel"].includes(sub)) return csStart(i, sub, bet);
    const opts = { choix: i.options.getString("choix"), pari: i.options.getString("pari"), numero: i.options.getInteger("numero") };
    if (sub === "roulette" && opts.pari === "numero" && (opts.numero === null || opts.numero < 0 || opts.numero > 36)) return reply(i, no(t("Choisis un `numero` entre 0 et 36.", "Pick a number from 0 to 36.")));
    addCoins(i.user.id, -bet);
    const r = casinoPlay(sub, opts);
    const gain = Math.floor(bet * r.mult);
    const total = addCoins(i.user.id, gain);
    const net = gain - bet;
    const e = embed(net > 0 ? 0x57f287 : net === 0 ? 0xf1c40f : 0xed4245)
      .setTitle(CS_GAME_NAMES[sub])
      .setDescription(`${r.show}\n\n${r.line}\n${net > 0 ? t(`**+${fmtCoins(net)}**`, `+${net}`) : net < 0 ? t(`**−${fmtCoins(-net)}**`, `−${-net}`) : ""}`)
      .setFooter({ text: t(`Mise : ${bet} · Solde : ${total} pièces`, `Bet: ${bet} · Balance: ${total}`) });
    await i.reply({ embeds: [e] });
    if (r.mult >= 5 && cfg.channels.wins) {
      const ch = await Promise.resolve(i.guild.channels.fetch?.(cfg.channels.wins)).catch(() => null);
      ch?.send?.({ embeds: [embed(0xf1c40f).setDescription(t(`🏆 ${i.user} vient de gagner **${fmtCoins(gain)}** à ${CS_GAME_NAMES[sub]} (×${r.mult}) !`, `🏆 ${i.user} won ${gain}!`))], allowedMentions: { parse: [] } }).catch(() => {});
    }
  };

  /* ---------- /recrutement and /staff: staff applications from A to Z, and a promotions channel ---------- */
  const RC = () => db.cfg.recruit;
  const RD = () => db.recruit;
  const rcPos = (id) => RC().positions.find((p) => p.id === id) || null;
  const rcSlug = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 20) || "poste";
  const rcPlain = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^\x20-\x7e]/g, "").trim();
  const rcIsRecruiter = (member) => Boolean(member?.permissions?.has?.(P.ManageGuild) || RC().recruiters.some((r) => member?.roles?.cache?.has?.(r)));
  const rcStaffRoles = () => [...new Set([RC().baseRoleId, ...RC().ranks, ...RC().positions.map((p) => p.roleId)].filter(Boolean))];
  /* the panel people use to apply */
  function rcPanelBody() {
    const cfg = RC();
    const open = cfg.open && cfg.positions.some((p) => p.open);
    const cond = [cfg.minAccountDays && t(`compte de plus de **${cfg.minAccountDays} jours**`, `account older than ${cfg.minAccountDays} days`), cfg.minServerDays && t(`sur le serveur depuis **${cfg.minServerDays} jours**`, `on the server for ${cfg.minServerDays} days`), cfg.minLevel && t(`niveau **${cfg.minLevel}** minimum`, `level ${cfg.minLevel} at least`), cfg.maxWarns >= 0 && t(`**${cfg.maxWarns}** avertissement(s) maximum`, `${cfg.maxWarns} warning(s) at most`)].filter(Boolean);
    const e = embed(open ? 0x57f287 : 0xed4245)
      .setTitle(cfg.panel.title || t("📋  Recrutement staff", "📋  Staff recruitment"))
      .setDescription(`${cfg.panel.description || t("Tu veux faire partie de l'équipe ? Choisis un poste ci-dessous et réponds aux questions. Le staff lit chaque candidature et te répond en privé.", "Want to join the team? Pick a position below and answer the questions.")}\n\n${open ? t("🟢 **Les candidatures sont ouvertes**", "🟢 **Applications are open**") : t("🔴 **Les candidatures sont fermées** pour le moment", "🔴 **Applications are closed** for now")}`)
      .addFields(...cfg.positions.slice(0, 20).map((p) => ({ name: `${p.emoji} ${p.name} ${p.open && cfg.open ? "🟢" : "🔒"}`, value: p.description || "​", inline: true })));
    if (cond.length) e.addFields({ name: t("📌 Conditions", "📌 Requirements"), value: cond.map((c) => `• ${c}`).join("\n") });
    if (/^https?:\/\//.test(cfg.panel.image || "")) e.setImage(cfg.panel.image);
    const opts = cfg.positions.filter((p) => p.open).slice(0, 25);
    const components = open && opts.length ? [new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId("rc:pick").setPlaceholder(t("📋 Choisis le poste", "📋 Pick the position")).addOptions(opts.map((p) => ({ label: p.name.slice(0, 100), value: p.id, description: (p.description || "").slice(0, 100) || undefined, emoji: p.emoji || undefined }))))] : [];
    return { embeds: [e], components, allowedMentions: { parse: [] } };
  }
  async function rcRefreshPanels() {
    for (const p of [...RC().panels]) {
      const ch = await Promise.resolve(client?.channels?.fetch?.(p.channelId)).catch(() => null);
      const m = ch ? await Promise.resolve(ch.messages?.fetch?.(p.msgId)).catch(() => null) : null;
      if (!m) {
        if (ch) RC().panels = RC().panels.filter((x) => x !== p);
        continue;
      }
      await m.edit(rcPanelBody()).catch(() => {});
    }
    save();
  }
  /* can this member apply? ("" = yes) */
  function rcCheck(member, pos) {
    const cfg = RC();
    const id = member.id || member.user?.id;
    if (!cfg.open || !pos?.open) return t("Les candidatures pour ce poste sont fermées.", "Applications for this position are closed.");
    if (RD().blacklist[id]) return t("Tu ne peux pas postuler.", "You cannot apply.");
    if (pos.roleId && member.roles?.cache?.has?.(pos.roleId)) return t(`Tu es déjà **${pos.name}**.`, `You are already ${pos.name}.`);
    for (const a of Object.values(RD().apps)) if (a.user === id && (a.status === "pending" || a.status === "interview") && a.channelId && member.guild?.channels?.cache && !member.guild.channels.cache.get(a.channelId)) a.status = "cancelled"; // its ticket was deleted
    const pending = Object.values(RD().apps).find((a) => a.user === id && (a.status === "pending" || a.status === "interview"));
    if (pending) return t(`Ta candidature **#${pending.n}** est déjà en cours d'examen. Patiente un peu 🙏`, `Your application #${pending.n} is being reviewed.`);
    const last = RD().last[id];
    if (last && cfg.cooldownDays && Date.now() - last < cfg.cooldownDays * 86_400_000) return t(`Tu pourras repostuler <t:${Math.floor((last + cfg.cooldownDays * 86_400_000) / 1000)}:R>.`, `You can apply again later.`);
    const created = member.user?.createdTimestamp;
    if (cfg.minAccountDays && created && Date.now() - created < cfg.minAccountDays * 86_400_000) return t(`Ton compte doit avoir au moins **${cfg.minAccountDays} jours**.`, `Your account must be ${cfg.minAccountDays} days old.`);
    if (cfg.minServerDays && member.joinedTimestamp && Date.now() - member.joinedTimestamp < cfg.minServerDays * 86_400_000) return t(`Tu dois être sur le serveur depuis au moins **${cfg.minServerDays} jours**.`, `You must be on the server for ${cfg.minServerDays} days.`);
    if (cfg.minLevel && levelOf(db.xp[id] || 0).level < cfg.minLevel) return t(`Il faut être au moins **niveau ${cfg.minLevel}** (tu es niveau ${levelOf(db.xp[id] || 0).level}). Parle un peu plus sur le serveur !`, `You need level ${cfg.minLevel}.`);
    if (cfg.maxWarns >= 0 && (db.warns[id]?.length || 0) > cfg.maxWarns) return t(`Tu as trop d'avertissements (${db.warns[id].length}) pour postuler.`, "Too many warnings to apply.");
    return "";
  }
  async function rcOpen(i, posId) {
    const pos = rcPos(posId);
    const why = rcCheck(i.member, pos);
    if (why) return reply(i, no(why));
    const modal = new ModalBuilder().setCustomId(`rc:m:${pos.id}`).setTitle(`${pos.emoji} ${t("Candidature", "Application")} ${pos.name}`.slice(0, 45));
    pos.questions.slice(0, 5).forEach((q, k) => modal.addComponents(new ActionRowBuilder().addComponents(qInput(q, k))));
    if (!pos.questions.length) modal.addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId("q0").setLabel(t("Pourquoi toi ?", "Why you?")).setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(1000)));
    return i.showModal(modal);
  }
  /* the card the recruiters see */
  function rcCard(app, guild) {
    const pos = rcPos(app.pos) || { name: app.posName || "?", emoji: "📋", questions: [] };
    const col = { pending: 0xf1c40f, interview: 0x5865f2, accepted: 0x57f287, refused: 0xed4245, cancelled: 0x747f8d }[app.status];
    const state = { cancelled: t("🚫 Annulée", "🚫 Cancelled"), pending: t("⏳ En attente", "⏳ Pending"), interview: t("💬 En entretien", "💬 Interview"), accepted: t(`✅ Acceptée par <@${app.by}>`, `✅ Accepted by <@${app.by}>`), refused: t(`❌ Refusée par <@${app.by}>`, `❌ Refused by <@${app.by}>`) }[app.status];
    const m = guild?.members?.cache?.get?.(app.user);
    const info = app.info || {};
    const e = embed(col)
      .setTitle(`${pos.emoji} ${t("Candidature", "Application")} #${app.n} · ${pos.name}`)
      .setDescription(`<@${app.user}> · ${state}${app.reason ? `\n> ${app.reason}` : ""}`)
      .addFields(
        ...app.answers.map((a, k) => ({ name: String(pos.questions[k]?.label || app.labels?.[k] || `Question ${k + 1}`).slice(0, 256), value: String(a || "—").slice(0, 1024) })),
        { name: t("👤 Profil", "👤 Profile"), value: t(`Compte : <t:${Math.floor((info.created || 0) / 1000)}:R>\nArrivé : ${info.joined ? `<t:${Math.floor(info.joined / 1000)}:R>` : "?"}\nNiveau **${info.level ?? 0}** · ⚠️ ${info.warns ?? 0} warn(s)\n📨 ${info.invites ?? 0} invitation(s) · ⭐ ${info.vouches ?? 0} vouch(es)`, "Profile"), inline: true },
        { name: t("🗳️ Avis du staff", "🗳️ Staff votes"), value: `👍 **${app.up.length}** · 👎 **${app.down.length}**${app.up.length + app.down.length ? `\n-# ${[...app.up.map((u) => `👍<@${u}>`), ...app.down.map((u) => `👎<@${u}>`)].join(" ").slice(0, 900)}` : ""}`, inline: true }
      )
      .setThumbnail(m?.user?.displayAvatarURL?.() || info.avatar || null)
      .setFooter({ text: t(`Envoyée le ${new Date(app.at).toLocaleString("fr-FR", { timeZone: "Europe/Paris" })}`, `Sent ${new Date(app.at).toISOString()}`) });
    const done = ["accepted", "refused", "cancelled"].includes(app.status);
    const close = new ButtonBuilder().setCustomId(`rc:close:${app.n}`).setLabel(t("Fermer le ticket", "Close the ticket")).setEmoji("🔒").setStyle(ButtonStyle.Secondary);
    const rows = done
      ? [new ActionRowBuilder().addComponents(close)]
      : [
          new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`rc:ok:${app.n}`).setLabel(t("Accepter", "Accept")).setEmoji("✅").setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId(`rc:no:${app.n}`).setLabel(t("Refuser", "Refuse")).setEmoji("❌").setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId(`rc:up:${app.n}`).setEmoji("👍").setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(`rc:down:${app.n}`).setEmoji("👎").setStyle(ButtonStyle.Secondary),
            close
          ),
        ];
    return { embeds: [e], components: rows, allowedMentions: { parse: [] } };
  }
  /* the line in the applications channel: who, which position, where the ticket is, where it is at */
  function rcSummary(app) {
    const state = { cancelled: t("🚫 Annulée", "🚫 Cancelled"), pending: t("⏳ En attente", "⏳ Pending"), interview: t("💬 En discussion", "💬 Talking"), accepted: t(`✅ Acceptée par <@${app.by}>`, "✅ Accepted"), refused: t(`❌ Refusée par <@${app.by}>`, "❌ Refused") }[app.status];
    const col = { pending: 0xf1c40f, interview: 0x5865f2, accepted: 0x57f287, refused: 0xed4245, cancelled: 0x747f8d }[app.status];
    return { embeds: [embed(col).setDescription(`📋 **#${app.n}** · <@${app.user}> · ${rcPos(app.pos)?.emoji || ""} **${app.posName}**\n${app.channelId ? `🎫 <#${app.channelId}> · ` : ""}${state} · 👍 ${app.up.length} · 👎 ${app.down.length}`)], components: [], allowedMentions: { parse: [] } };
  }
  async function rcRefreshCard(app, guild) {
    for (const [chId, msgId, body] of [[RC().reviewChannelId, app.msgId, rcSummary(app)], [app.channelId, app.intMsgId, rcCard(app, guild)]]) {
      if (!chId || !msgId) continue;
      const ch = await Promise.resolve(guild.channels.fetch(chId)).catch(() => null);
      const m = ch ? await Promise.resolve(ch.messages?.fetch?.(msgId)).catch(() => null) : null;
      await m?.edit?.(body).catch(() => {});
    }
  }
  async function rcSubmit(i, posId) {
    const pos = rcPos(posId);
    const why = rcCheck(i.member, pos);
    if (why) return reply(i, no(why));
    const review = RC().reviewChannelId && (await Promise.resolve(i.guild.channels.fetch(RC().reviewChannelId)).catch(() => null));
    if (!review?.send && !RC().categoryId) return reply(i, no(t("Le recrutement n'est pas encore installé (le staff doit faire `/recrutement setup`).", "Recruitment is not set up.")));
    await i.deferReply({ flags: ephemeral });
    const answers = (pos.questions.length ? pos.questions.slice(0, 5) : [0]).map((_, k) => String(i.fields.getTextInputValue(`q${k}`) || "").trim());
    RD().n = (RD().n || 0) + 1;
    const id = i.user.id;
    const app = {
      n: RD().n,
      user: id,
      pos: pos.id,
      posName: pos.name,
      labels: pos.questions.map((q) => q.label),
      answers,
      at: Date.now(),
      status: "pending",
      up: [],
      down: [],
      by: "",
      reason: "",
      msgId: "",
      channelId: "",
      intMsgId: "",
      info: { created: i.user.createdTimestamp || 0, joined: i.member?.joinedTimestamp || 0, level: levelOf(db.xp[id] || 0).level, warns: db.warns[id]?.length || 0, invites: invReal(db.invites[id]), vouches: vouchStats(id).count, avatar: i.user.displayAvatarURL?.() || "" },
    };
    // the ticket: the candidate and the recruiters only
    const guild = i.guild;
    const me = client?.user?.id;
    const allow = [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles, P.EmbedLinks];
    const ping = RC().recruiters.filter((r) => guild.roles.cache.get(r));
    const parent = RC().categoryId && guild.channels.cache.get(RC().categoryId) ? RC().categoryId : undefined;
    const uname = String(i.member?.displayName || i.user.username || "membre").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 20) || "membre";
    const ticket = await Promise.resolve(guild.channels.create({ name: `candidature-${RD().n}-${uname}`, type: ChannelType.GuildText, parent, topic: `rc-ticket:${id}:${RD().n} · ${pos.name}`, permissionOverwrites: [{ id: guild.id, deny: [P.ViewChannel] }, { id, allow }, ...ping.map((r) => ({ id: r, allow })), ...(me ? [{ id: me, allow: [...allow, P.ManageChannels] }] : [])], reason: `candidature #${RD().n}` })).catch(() => null);
    if (!ticket) {
      RD().n--;
      return i.editReply(no(t("Je n'ai pas pu créer ton ticket de candidature (il me faut « Gérer les salons »). Préviens le staff.", "I could not make your application ticket.")));
    }
    app.channelId = ticket.id;
    RD().apps[app.n] = app;
    RD().last[id] = Date.now();
    const card = await ticket.send({ content: `<@${id}>${ping.length ? ` ${ping.map((r) => `<@&${r}>`).join(" ")}` : ""}\n${t(`👋 Merci pour ta candidature **${pos.emoji} ${pos.name}** ! Le staff va la lire ici et peut te poser des questions dans ce ticket.`, `Thanks for applying for ${pos.name}!`)}`, ...rcCard(app, guild), allowedMentions: { users: [id], roles: ping } }).catch(() => null);
    app.intMsgId = card?.id || "";
    const msg = review?.send ? await review.send(rcSummary(app)).catch(() => null) : null;
    app.msgId = msg?.id || "";
    save(true);
    log(i.guild, `📋 **Candidature #${app.n}** (${pos.name}) de ${i.user}`, 0xf1c40f);
    i.user.send?.({ embeds: [embed(0xf1c40f).setTitle(t(`📋 Candidature #${app.n} envoyée`, `📋 Application #${app.n} sent`)).setDescription(t(`Ta candidature pour **${pos.emoji} ${pos.name}** sur **${i.guild.name}** a bien été reçue. Le staff va la lire et tu recevras la réponse ici. Bonne chance ! 🍀`, `Your application for ${pos.name} was received.`))] }).catch(() => {});
    return i.editReply(ok(t(`Candidature **#${app.n}** pour **${pos.emoji} ${pos.name}** envoyée ! Ton ticket : ${ticket}`, `Application #${app.n} sent! Your ticket: ${ticket}`)));
  }
  /* the promotions channel */
  async function rcAnnounce(guild, kind, member, roleId, by, reason) {
    const ch = RC().promoChannelId && (await Promise.resolve(guild.channels.fetch(RC().promoChannelId)).catch(() => null));
    if (!ch?.send) return;
    const role = roleId && guild.roles.cache.get(roleId);
    const rank = role?.name || "Staff";
    const look = { join: ["#0b5e3a", "#57f287", t("🎉  Nouveau membre du staff", "🎉  New staff member"), t(`Bienvenue dans l'équipe ${member} ! Tu es maintenant **${rank}** 💜`, `Welcome to the team ${member}! You are now **${rank}**`)], up: ["#5a3a05", "#f1c40f", t("⬆️  Promotion", "⬆️  Promotion"), t(`Félicitations ${member} ! Tu passes **${rank}** 🎉`, `Congrats ${member}! You are now **${rank}**`)], down: ["#4a1d1d", "#e67e22", t("⬇️  Rétrogradation", "⬇️  Demotion"), t(`${member} passe **${rank}**.`, `${member} is now **${rank}**.`)], out: ["#3a0b0b", "#ed4245", t("🚪  Départ du staff", "🚪  Left the staff"), t(`${member} ne fait plus partie du staff.`, `${member} left the staff.`)] }[kind];
    const title = { join: "NOUVEAU STAFF", up: "PROMOTION", down: "RETROGRADATION", out: "DEPART DU STAFF" }[kind];
    let file = null;
    try {
      file = new AttachmentBuilder(gfx.banner(title, rcPlain(kind === "out" ? member.user?.username || member.displayName : rank).toUpperCase().slice(0, 24) || "STAFF", look[0], look[1]), { name: "staff.png" });
    } catch {
      /* no picture: the message alone */
    }
    const e = embed(parseInt(look[1].slice(1), 16)).setTitle(look[2]).setDescription(`${look[3]}${reason ? `\n> ${reason}` : ""}`).setThumbnail(member.user?.displayAvatarURL?.() || null).setFooter({ text: t(`Par ${by?.username || by?.user?.username || "le staff"}`, `By ${by?.username || "staff"}`) }).setTimestamp(new Date());
    if (file) e.setImage("attachment://staff.png");
    await ch.send({ content: kind === "out" ? undefined : `${member}`, embeds: [e], files: file ? [file] : [], allowedMentions: { users: kind === "out" ? [] : [member.id] } }).catch(() => {});
  }
  const rcHistory = (userId, entry) => (RD().history[userId] ||= []).push({ ...entry, at: Date.now() });
  async function rcDecide(i, app, accepted, reason) {
    const guild = i.guild;
    const pos = rcPos(app.pos);
    app.status = accepted ? "accepted" : "refused";
    app.by = i.user.id;
    app.reason = String(reason || "").slice(0, 500);
    const member = await Promise.resolve(guild.members.fetch(app.user)).catch(() => null);
    let note = "";
    if (accepted && member) {
      const give = [pos?.roleId, RC().baseRoleId].filter((r) => r && guild.roles.cache.get(r));
      if (give.length && !(await Promise.resolve(member.roles.add(give, `recrutement #${app.n}`)).then(() => true).catch(() => false))) note = t(" ⚠️ Je n'ai pas pu donner le rôle (mon rôle doit être au-dessus).", " ⚠️ I could not give the role.");
      rcHistory(app.user, { type: "join", role: pos?.roleId || "", by: i.user.id, reason: app.reason });
      await rcAnnounce(guild, "join", member, pos?.roleId || RC().baseRoleId, i.user, "");
    }
    save(true);
    await rcRefreshCard(app, guild);
    const dm = accepted ? t(`🎉 **Félicitations !** Ta candidature **#${app.n}** pour **${pos?.emoji || ""} ${app.posName}** sur **${guild.name}** est **acceptée** ! Bienvenue dans le staff 💜${app.reason ? `\n> ${app.reason}` : ""}`, `🎉 Your application #${app.n} was accepted!`) : t(`Ta candidature **#${app.n}** pour **${app.posName}** sur **${guild.name}** n'a pas été retenue cette fois.${app.reason ? `\n> **Raison :** ${app.reason}` : ""}${RC().cooldownDays ? `\nTu pourras repostuler dans ${RC().cooldownDays} jours. Ne lâche rien 💪` : ""}`, `Your application #${app.n} was not accepted.`);
    member?.user?.send?.(dm).catch(() => {});
    const tch = app.channelId && (await Promise.resolve(guild.channels.fetch(app.channelId)).catch(() => null));
    tch?.send?.({ content: `<@${app.user}>`, embeds: [embed(accepted ? 0x57f287 : 0xed4245).setDescription(dm)], allowedMentions: { users: [app.user] } }).catch(() => {});
    log(guild, `📋 Candidature #${app.n} ${accepted ? "acceptée" : "refusée"} par ${i.user}${app.reason ? ` · ${app.reason}` : ""}`, accepted ? 0x57f287 : 0xed4245);
    return note;
  }
  async function rcButton(i, kind, arg) {
    if (kind === "pick") return rcOpen(i, i.values?.[0] || "");
    if (kind === "m") return rcSubmit(i, arg);
    const app = RD().apps[arg];
    if (kind === "close") {
      if (!rcIsRecruiter(i.member)) return reply(i, no(t("Réservé aux recruteurs.", "Recruiters only.")));
      if (app && (app.status === "pending" || app.status === "interview")) return reply(i, no(t("Accepte ou refuse d'abord la candidature.", "Accept or refuse the application first.")));
      await i.reply({ content: t("🔒 Fermeture du ticket…", "🔒 Closing…") }).catch(() => {});
      return closeTicketChannel(i.channel, i.user, "candidature terminée");
    }
    if (!app) return reply(i, no(t("Candidature introuvable.", "Application not found.")));
    if (!rcIsRecruiter(i.member)) return reply(i, no(t("Seuls les recruteurs peuvent faire ça.", "Recruiters only.")));
    if (["accepted", "refused", "cancelled"].includes(app.status)) return reply(i, no(t("Cette candidature est déjà traitée.", "Already decided.")));
    if (kind === "up" || kind === "down") {
      const me = i.user.id;
      const same = app[kind].includes(me);
      app.up = app.up.filter((u) => u !== me);
      app.down = app.down.filter((u) => u !== me);
      if (!same) app[kind].push(me);
      save();
      await i.update(rcCard(app, i.guild)).catch(() => {});
      rcRefreshCard(app, i.guild).catch(() => {});
      return;
    }
    if (kind === "ok") {
      await i.deferReply({ flags: ephemeral });
      const note = await rcDecide(i, app, true, "");
      return i.editReply(ok(t(`Candidature #${app.n} acceptée : <@${app.user}> rejoint le staff.${note}`, `Accepted.${note}`)));
    }
    if (kind === "no") {
      const modal = new ModalBuilder().setCustomId(`rc:nr:${app.n}`).setTitle(t(`Refuser la candidature #${app.n}`, `Refuse #${app.n}`));
      modal.addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId("reason").setLabel(t("Raison (envoyée au candidat)", "Reason (sent to the candidate)")).setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(500)));
      return i.showModal(modal);
    }
    if (kind === "nr") {
      await i.deferReply({ flags: ephemeral });
      await rcDecide(i, app, false, i.fields.getTextInputValue("reason"));
      return i.editReply(ok(t(`Candidature #${app.n} refusée.`, "Refused.")));
    }
  }
  async function rcAutocomplete(i) {
    const q = String(i.options.getFocused?.() || "").toLowerCase();
    return i.respond(RC().positions.filter((p) => !q || p.name.toLowerCase().includes(q) || p.id.includes(q)).slice(0, 25).map((p) => ({ name: `${p.emoji} ${p.name}`.slice(0, 100), value: p.id }))).catch(() => {});
  }
  H.recrutement = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    const sub = i.options.getSubcommand();
    const cfg = RC();
    const s = (k) => i.options.getString(k);
    if (sub === "setup") {
      await i.deferReply({ flags: ephemeral });
      const guild = i.guild;
      const made = [];
      const mkRole = async (name, color) => {
        const r = await Promise.resolve(guild.roles.create({ name, colors: { primaryColor: color }, reason: "recrutement" })).catch(() => null);
        if (r) made.push(`${r}`);
        return r?.id || "";
      };
      if (!cfg.baseRoleId || !guild.roles.cache.get(cfg.baseRoleId)) cfg.baseRoleId = await mkRole("🛡️ Staff", 0x8f63ff);
      const colors = [0x3498db, 0xe67e22, 0xe91e63, 0x1abc9c, 0x9b59b6];
      for (const [k, p] of cfg.positions.entries()) if (!p.roleId || !guild.roles.cache.get(p.roleId)) p.roleId = await mkRole(`${p.emoji} ${p.name}`, colors[k % colors.length]);
      if (!cfg.ranks.length) cfg.ranks = cfg.positions.map((p) => p.roleId).filter(Boolean);
      const me = guild.members?.me?.id;
      const staffOnly = [{ id: guild.id, deny: [P.ViewChannel] }, ...(cfg.baseRoleId ? [{ id: cfg.baseRoleId, allow: [P.ViewChannel, P.SendMessages, P.ReadMessageHistory] }] : []), ...(me ? [{ id: me, allow: [P.ViewChannel, P.SendMessages, P.EmbedLinks, P.ManageChannels] }] : [])];
      const readOnly = [{ id: guild.id, allow: [P.ViewChannel, P.ReadMessageHistory], deny: [P.SendMessages] }, ...(me ? [{ id: me, allow: [P.ViewChannel, P.SendMessages, P.EmbedLinks] }] : [])];
      let cat = cfg.categoryId && guild.channels.cache.get(cfg.categoryId);
      if (!cat) cat = await Promise.resolve(guild.channels.create({ name: t("📋 RECRUTEMENT", "📋 RECRUITMENT"), type: ChannelType.GuildCategory, reason: "recrutement" })).catch(() => null);
      if (!cat) return i.editReply(no(t("Je n'ai pas pu créer la catégorie (il me faut « Gérer les salons » et « Gérer les rôles »).", "I could not make the category.")));
      cfg.categoryId = cat.id;
      const mk = async (key, name, ow) => {
        if (cfg[key] && guild.channels.cache.get(cfg[key])) return guild.channels.cache.get(cfg[key]);
        const ch = await Promise.resolve(guild.channels.create({ name, type: ChannelType.GuildText, parent: cat.id, permissionOverwrites: ow, reason: "recrutement" })).catch(() => null);
        if (ch) {
          cfg[key] = ch.id;
          made.push(`${ch}`);
        }
        return ch;
      };
      const panelCh = await mk("panelChannelId", t("📋・recrutement", "📋・recruitment"), readOnly);
      await mk("reviewChannelId", t("📥・candidatures", "📥・applications"), staffOnly);
      await mk("promoChannelId", t("🎉・promotions", "🎉・promotions"), readOnly);
      save(true);
      let posted = false;
      if (panelCh?.send) {
        const m = await panelCh.send(rcPanelBody()).catch(() => null);
        if (m) {
          cfg.panels = [...cfg.panels, { channelId: panelCh.id, msgId: m.id }].slice(-5);
          posted = true;
          save(true);
        }
      }
      return i.editReply({ content: ok(t(`Recrutement installé !\n• Créés : ${made.join(" ") || "rien de nouveau"}\n• ${posted ? `Panel posté dans ${panelCh}` : "Panel non posté"}\n• Chaque candidature ouvre un **ticket privé** (candidat + recruteurs) dans cette catégorie · liste dans <#${cfg.reviewChannelId}> · Promotions : <#${cfg.promoChannelId}>\n\nÀ régler ensuite : \`/recrutement recruteurs\` (qui juge les candidatures), \`/recrutement conditions\`, \`/recrutement question\`, et l'ordre des rangs avec \`/staff rang-ajouter\`.`, "Recruitment set up!")), allowedMentions: { parse: [] } });
    }
    if (sub === "panel") {
      const ch = i.options.getChannel("salon") || i.channel;
      for (const [opt, key] of [["titre", "title"], ["texte", "description"], ["image", "image"]]) {
        const v = s(opt);
        if (v !== null) cfg.panel[key] = v === "-" ? "" : v.replace(/\\n/g, "\n").slice(0, key === "description" ? 3000 : 500);
      }
      const m = await Promise.resolve(ch?.send?.(rcPanelBody())).catch(() => null);
      if (m) cfg.panels = [...cfg.panels, { channelId: ch.id, msgId: m.id }].slice(-5);
      save(true);
      await rcRefreshPanels();
      return reply(i, m ? ok(t(`Panel posté dans ${ch}.`, `Panel posted in ${ch}.`)) : no(t("Je n'ai pas pu poster ici.", "I could not post here.")));
    }
    if (sub === "ouvrir" || sub === "fermer") {
      const p = s("poste") ? rcPos(s("poste")) : null;
      if (s("poste") && !p) return reply(i, no(t("Poste introuvable.", "Position not found.")));
      if (p) p.open = sub === "ouvrir";
      else cfg.open = sub === "ouvrir";
      save(true);
      await rcRefreshPanels();
      return reply(i, ok(sub === "ouvrir" ? t(`🟢 Candidatures ouvertes${p ? ` pour **${p.name}**` : ""}.`, "Open.") : t(`🔴 Candidatures fermées${p ? ` pour **${p.name}**` : ""}.`, "Closed.")));
    }
    if (sub === "poste-ajouter") {
      if (cfg.positions.length >= 20) return reply(i, no(t("20 postes au maximum.", "20 positions at most.")));
      const name = s("nom").slice(0, 60);
      let id = rcSlug(name);
      for (let n = 2; rcPos(id); n++) id = `${rcSlug(name)}-${n}`;
      const role = i.options.getRole("role");
      cfg.positions.push({ id, name, emoji: s("emoji") || "📋", description: (s("description") || "").slice(0, 100), roleId: role?.id || "", open: true, questions: rcCommon() });
      save(true);
      await rcRefreshPanels();
      return reply(i, ok(t(`Poste **${name}** ajouté avec 4 questions de base. Ajoute-en avec \`/recrutement question\`.${role ? "" : " Donne-lui un rôle avec `/recrutement poste-modifier`."}`, `Position ${name} added.`)));
    }
    const pos = rcPos(s("poste"));
    if (["poste-modifier", "poste-supprimer", "question"].includes(sub) && !pos) return reply(i, no(t("Poste introuvable : choisis-le dans la liste.", "Position not found.")));
    if (sub === "poste-modifier") {
      if (s("nom") !== null) pos.name = s("nom").slice(0, 60);
      if (s("emoji") !== null) pos.emoji = s("emoji").slice(0, 40) || "📋";
      if (s("description") !== null) pos.description = s("description").slice(0, 100);
      const role = i.options.getRole("role");
      if (role) pos.roleId = role.id;
      save(true);
      await rcRefreshPanels();
      return reply(i, ok(t(`Poste **${pos.emoji} ${pos.name}** modifié${pos.roleId ? ` · rôle <@&${pos.roleId}>` : ""}.`, "Changed.")));
    }
    if (sub === "poste-supprimer") {
      cfg.positions = cfg.positions.filter((p) => p !== pos);
      save(true);
      await rcRefreshPanels();
      return reply(i, ok(t(`Poste **${pos.name}** supprimé.`, "Deleted.")));
    }
    if (sub === "question") {
      const action = s("action");
      if (action === "vider") pos.questions = [];
      else if (action === "retirer") {
        const n = i.options.getInteger("numero");
        if (!n || n > pos.questions.length) return reply(i, no(t("Numéro invalide.", "Invalid number.")));
        pos.questions.splice(n - 1, 1);
      } else if (action === "base") pos.questions = rcCommon();
      else if (action === "modifier") {
        const n = i.options.getInteger("numero");
        if (!n || n > pos.questions.length) return reply(i, no(t("Mets le `numero` de la question à changer.", "Give the `numero` of the question.")));
        const q = pos.questions[n - 1];
        if (s("texte")) q.label = s("texte").slice(0, 100);
        if (i.options.getBoolean("longue") !== null) q.long = i.options.getBoolean("longue");
        if (i.options.getBoolean("obligatoire") !== null) q.required = i.options.getBoolean("obligatoire");
      } else {
        if (pos.questions.length >= 5) return reply(i, no(t("5 questions au maximum (limite de Discord). Retires-en une d'abord.", "5 questions at most.")));
        if (!s("texte")) return reply(i, no(t("Écris la question dans `texte`.", "Write the question in `texte`.")));
        pos.questions.push({ label: s("texte").slice(0, 100), long: Boolean(i.options.getBoolean("longue")), required: i.options.getBoolean("obligatoire") !== false });
      }
      save(true);
      return reply(i, ok(t(`Questions de **${pos.name}** :\n${pos.questions.map((q, k) => `**${k + 1}.** ${q.label}${q.long ? " *(longue)*" : ""}${q.required === false ? " *(facultative)*" : ""}`).join("\n") || "*aucune*"}`, "Questions saved.")));
    }
    if (sub === "conditions") {
      for (const [opt, key] of [["age_compte", "minAccountDays"], ["jours_serveur", "minServerDays"], ["niveau", "minLevel"], ["warns_max", "maxWarns"], ["delai_jours", "cooldownDays"]]) {
        const v = i.options.getInteger(opt);
        if (v !== null) cfg[key] = v;
      }
      save(true);
      await rcRefreshPanels();
      return reply(i, ok(t(`Conditions : compte ≥ **${cfg.minAccountDays} j** · serveur ≥ **${cfg.minServerDays} j** · niveau ≥ **${cfg.minLevel}** · warns ≤ **${cfg.maxWarns < 0 ? "∞" : cfg.maxWarns}** · nouvelle candidature après **${cfg.cooldownDays} j**.`, "Requirements saved.")));
    }
    if (sub === "recruteurs") {
      const role = i.options.getRole("role");
      cfg.recruiters = cfg.recruiters.includes(role.id) ? cfg.recruiters.filter((r) => r !== role.id) : [...cfg.recruiters, role.id];
      save(true);
      return reply(i, ok(t(`Recruteurs (voient et jugent les candidatures) : ${cfg.recruiters.map((r) => `<@&${r}>`).join(" ") || "*seulement les admins*"}`, "Recruiters saved.")));
    }
    if (sub === "candidatures") {
      const list = Object.values(RD().apps).filter((a) => a.status === "pending" || a.status === "interview").slice(-20);
      return i.reply({ flags: ephemeral, allowedMentions: { parse: [] }, embeds: [embed(0xf1c40f).setTitle(t("📥  Candidatures en cours", "📥  Open applications")).setDescription(list.map((a) => `**#${a.n}** <@${a.user}> · ${a.posName} · ${a.status === "interview" ? `💬 <#${a.channelId}>` : "⏳"} · 👍${a.up.length} 👎${a.down.length}`).join("\n") || t("*Aucune.*", "*None.*"))] });
    }
    if (sub === "annuler") {
      const app = RD().apps[i.options.getInteger("numero")];
      if (!app) return reply(i, no(t("Candidature introuvable.", "Application not found.")));
      if (["accepted", "refused", "cancelled"].includes(app.status)) return reply(i, no(t("Cette candidature est déjà terminée.", "Already over.")));
      app.status = "cancelled";
      app.by = i.user.id;
      delete RD().last[app.user]; // they can apply again right away
      save(true);
      await rcRefreshCard(app, i.guild);
      return reply(i, ok(t(`Candidature #${app.n} annulée : <@${app.user}> peut repostuler tout de suite.${app.channelId ? ` Le ticket <#${app.channelId}> peut être fermé avec 🔒.` : ""}`, "Cancelled.")));
    }
    if (sub === "blacklist") {
      const user = i.options.getUser("membre");
      if (RD().blacklist[user.id]) delete RD().blacklist[user.id];
      else RD().blacklist[user.id] = { by: i.user.id, at: Date.now() };
      save(true);
      return reply(i, ok(RD().blacklist[user.id] ? t(`<@${user.id}> ne peut plus postuler.`, "Blacklisted.") : t(`<@${user.id}> peut de nouveau postuler.`, "Removed from the blacklist.")));
    }
  };
  /* the staff ladder */
  H.staff = async (i) => {
    const sub = i.options.getSubcommand();
    const cfg = RC();
    const guild = i.guild;
    if (sub === "liste") {
      const lines = [];
      for (const r of [...cfg.ranks].reverse()) {
        const role = guild.roles.cache.get(r);
        if (!role) continue;
        const who = [...(role.members?.values?.() || [])].map((m) => `${m}`);
        lines.push(`**${role.name}** (${who.length})\n${who.join(" ") || "—"}`);
      }
      return i.reply({ embeds: [embed(0x8f63ff).setTitle(t("🛡️  L'équipe du staff", "🛡️  The staff team")).setDescription(lines.join("\n\n") || t("*Aucun rang : `/staff rang-ajouter`.*", "*No rank yet.*"))], allowedMentions: { parse: [] } });
    }
    if (!rcIsRecruiter(i.member) && need_perm(i, P.ManageRoles)) return;
    if (sub === "rang-ajouter" || sub === "rang-retirer") {
      if (need_perm(i, P.ManageGuild)) return;
      const role = i.options.getRole("role");
      cfg.ranks = cfg.ranks.filter((r) => r !== role.id);
      if (sub === "rang-ajouter") {
        const at = i.options.getInteger("position");
        if (at && at <= cfg.ranks.length) cfg.ranks.splice(at - 1, 0, role.id);
        else cfg.ranks.push(role.id);
      }
      save(true);
      return reply(i, ok(t(`Ordre des rangs (du plus bas au plus haut) :\n${cfg.ranks.map((r, k) => `**${k + 1}.** <@&${r}>`).join("\n") || "*aucun*"}`, "Ranks saved.")));
    }
    if (sub === "rangs") return reply(i, ok(t(`Rangs du plus bas au plus haut :\n${cfg.ranks.map((r, k) => `**${k + 1}.** <@&${r}>`).join("\n") || "*aucun : `/staff rang-ajouter`*"}`, "Ranks.")));
    const user = i.options.getUser("membre");
    const member = await Promise.resolve(guild.members.fetch(user.id)).catch(() => null);
    if (!member) return reply(i, no(t("Ce membre n'est pas sur le serveur.", "This member is not on the server.")));
    if (sub === "historique") {
      const h = (RD().history[user.id] || []).slice(-15).reverse();
      const icon = { join: "🎉", up: "⬆️", down: "⬇️", out: "🚪" };
      return reply(i, h.length ? h.map((x) => `${icon[x.type] || "•"} <t:${Math.floor(x.at / 1000)}:d> ${x.role ? `<@&${x.role}>` : ""} · <@${x.by}>${x.reason ? ` · ${x.reason}` : ""}`).join("\n") : t("Aucun historique.", "No history."));
    }
    const reason = (i.options.getString("raison") || "").slice(0, 300);
    const has = cfg.ranks.map((r, k) => [r, k]).filter(([r]) => member.roles.cache.has(r));
    const cur = has.length ? has[has.length - 1][1] : -1;
    const me = guild.members?.me;
    const canGive = (rid) => {
      const r = guild.roles.cache.get(rid);
      return r && (!me?.roles?.highest || me.roles.highest.comparePositionTo?.(r) > 0) && (i.member.id === guild.ownerId || !i.member.roles?.highest || i.member.roles.highest.comparePositionTo?.(r) > 0);
    };
    if (sub === "promouvoir" || sub === "retrograder") {
      const picked = i.options.getRole("rang");
      let target = picked ? cfg.ranks.indexOf(picked.id) : sub === "promouvoir" ? cur + 1 : cur - 1;
      if (picked && target < 0) return reply(i, no(t("Ce rôle n'est pas dans les rangs du staff (`/staff rang-ajouter`).", "This role is not a staff rank.")));
      if (target < 0 || target >= cfg.ranks.length) return reply(i, no(sub === "promouvoir" ? t("Il est déjà au rang le plus haut (ou aucun rang n'est réglé).", "Already the highest rank.") : t("Il est déjà au rang le plus bas : utilise `/staff virer` pour le retirer du staff.", "Already the lowest rank.")));
      const rid = cfg.ranks[target];
      if (!canGive(rid)) return reply(i, no(t("Ce rang est au-dessus de ton rôle ou du mien : impossible.", "This rank is above your role or mine.")));
      const remove = has.map(([r]) => r).filter((r) => r !== rid && canGive(r));
      const add = [rid, cfg.baseRoleId].filter((r) => r && guild.roles.cache.get(r) && !member.roles.cache.has(r));
      try {
        if (remove.length) await member.roles.remove(remove, `staff: ${sub} par ${i.user.username}`);
        if (add.length) await member.roles.add(add, `staff: ${sub} par ${i.user.username}`);
      } catch {
        return reply(i, no(t("Je n'ai pas pu changer ses rôles (il me faut « Gérer les rôles » et un rôle plus haut).", "I could not change the roles.")));
      }
      const kind = cur < 0 ? "join" : target > cur ? "up" : "down";
      rcHistory(user.id, { type: kind, role: rid, by: i.user.id, reason });
      save(true);
      await rcAnnounce(guild, kind, member, rid, i.user, reason);
      member.user?.send?.(kind === "down" ? t(`Tu passes **${guild.roles.cache.get(rid)?.name}** sur **${guild.name}**.${reason ? `\n> ${reason}` : ""}`, "Your rank changed.") : t(`🎉 Félicitations ! Tu passes **${guild.roles.cache.get(rid)?.name}** sur **${guild.name}** !${reason ? `\n> ${reason}` : ""}`, "🎉 Congrats on your promotion!")).catch(() => {});
      log(guild, `🛡️ ${kind === "down" ? "Rétrogradation" : "Promotion"} ${member} → <@&${rid}> par ${i.user}${reason ? ` · ${reason}` : ""}`, 0x8f63ff);
      return reply(i, ok(t(`${member} est maintenant <@&${rid}>. Annoncé dans <#${cfg.promoChannelId || i.channelId}>.`, `${member} is now <@&${rid}>.`)));
    }
    if (sub === "virer") {
      const remove = rcStaffRoles().filter((r) => member.roles.cache.has(r) && canGive(r));
      if (!remove.length) return reply(i, no(t("Il n'a aucun rôle du staff.", "No staff role.")));
      if (!(await Promise.resolve(member.roles.remove(remove, `staff: retiré par ${i.user.username}`)).then(() => true).catch(() => false))) return reply(i, no(t("Je n'ai pas pu retirer ses rôles.", "I could not remove the roles.")));
      rcHistory(user.id, { type: "out", role: "", by: i.user.id, reason });
      save(true);
      if (i.options.getBoolean("annoncer") !== false) await rcAnnounce(guild, "out", member, "", i.user, "");
      log(guild, `🛡️ ${member} retiré du staff par ${i.user}${reason ? ` · ${reason}` : ""}`, 0xed4245);
      return reply(i, ok(t(`${member} ne fait plus partie du staff (${remove.length} rôle(s) retiré(s)).`, "Removed from the staff.")));
    }
  };

  /* ---------- /pfp: a panel that finds a profile picture and a banner by theme and colour (Wallhaven, free public API) ---------- */
  const PF = () => db.cfg.pfp;
  // theme -> [id, name, search words, categories (general / anime / people), nekos.best category for the profile pictures]
  const PF_THEMES = () => [
    ["fille", t("👧 Fille anime", "👧 Anime girl"), "", "010", "waifu"],
    ["garcon", t("👦 Garçon anime", "👦 Anime boy"), "", "010", "husbando"],
    ["neko", t("🐱 Neko", "🐱 Neko"), "", "010", "neko"],
    ["kitsune", t("🦊 Kitsune", "🦊 Kitsune"), "", "010", "kitsune"],
    ["dark", t("🖤 Dark", "🖤 Dark"), "dark", "110"],
    ["aesthetic", t("✨ Aesthetic", "✨ Aesthetic"), "aesthetic", "110"],
    ["gaming", t("🎮 Gaming", "🎮 Gaming"), "video games", "110"],
    ["cute", t("🧸 Mignon", "🧸 Cute"), "cute", "010"],
    ["city", t("🌃 Ville / nuit", "🌃 City / night"), "city night", "100"],
    ["nature", t("🌿 Nature", "🌿 Nature"), "nature", "100"],
    ["space", t("🪐 Espace", "🪐 Space"), "space", "100"],
    ["cars", t("🏎️ Voitures", "🏎️ Cars"), "cars", "100"],
    ["minimal", t("⚪ Minimaliste", "⚪ Minimal"), "minimalism", "110"],
    ["neon", t("💡 Néon", "💡 Neon"), "neon", "110"],
  ];
  // the colours Wallhaven knows
  const PF_COLOURS = () => [
    ["violet", t("💜 Violet", "💜 Purple"), "663399"],
    ["rose", t("💗 Rose", "💗 Pink"), "ea4c88"],
    ["rouge", t("❤️ Rouge", "❤️ Red"), "cc0000"],
    ["orange", t("🧡 Orange", "🧡 Orange"), "ff6600"],
    ["jaune", t("💛 Jaune", "💛 Yellow"), "ffcc33"],
    ["vert", t("💚 Vert", "💚 Green"), "669900"],
    ["bleu", t("💙 Bleu", "💙 Blue"), "0066cc"],
    ["cyan", t("💠 Cyan", "💠 Cyan"), "66cccc"],
    ["noir", t("🖤 Noir", "🖤 Black"), "000000"],
    ["blanc", t("🤍 Blanc", "🤍 White"), "ffffff"],
    ["gris", t("🌫️ Gris", "🌫️ Grey"), "999999"],
  ];
  const pfCache = new Map(); // search url -> { at, list }
  /* anime profile pictures drawn by artists (nekos.best, free, the artist is credited) */
  async function pfNekos(cat) {
    const key = `nekos|${cat}`;
    let hit = pfCache.get(key);
    if (!hit || !hit.list.length || Date.now() - hit.at > 10 * 60_000) {
      const json = await fetch(`https://nekos.best/api/v2/${cat}?amount=20`, { headers: { "user-agent": "AzariBot/1.0 (Discord bot)" }, signal: AbortSignal.timeout(12_000) })
        .then((x) => (x.ok ? x.json() : null))
        .catch(() => null);
      hit = { at: Date.now(), list: (json?.results || []).filter((r) => r?.url).map((r) => ({ img: r.url, link: r.source_url || r.artist_href || "", credit: r.artist_name ? `art : ${r.artist_name}` : "nekos.best" })) };
      pfCache.set(key, hit);
    }
    return hit.list.length ? hit.list.splice(Math.floor(Math.random() * hit.list.length), 1)[0] : null;
  }
  async function pfSearch(theme, colour, kind) {
    const th = PF_THEMES().find((x) => x[0] === theme);
    if (kind === "pfp" && th?.[4]) {
      const got = await pfNekos(th[4]);
      if (got) return got;
    }
    const co = PF_COLOURS().find((x) => x[0] === colour);
    const ratios = kind === "pfp" ? "1x1,4x5,3x4,9x16,10x16" : "21x9,32x9,48x9,16x9";
    const pageKey = Math.floor(Date.now() / 600_000); // a new set of pages every 10 minutes
    const tries = [ratios, ""]; // with the right shape first, then any shape
    for (const r of tries) {
      // the best liked pictures of the last year (not just any), on a random page among the first ones
      const q = new URLSearchParams({ purity: "100", categories: th ? th[3] : "110", sorting: "toplist", topRange: "1y", order: "desc", page: String(1 + Math.floor(Math.random() * (r ? 3 : 5))) });
      if (th?.[2]) q.set("q", th[2]);
      if (co) q.set("colors", co[2]);
      if (r) q.set("ratios", r);
      if (kind === "banner") q.set("atleast", "1280x400");
      const url = `https://wallhaven.cc/api/v1/search?${q}`;
      const key = `${theme}|${colour}|${kind}|${r}|${pageKey}`;
      let hit = pfCache.get(key);
      if (!hit || !hit.list.length || Date.now() - hit.at > 10 * 60_000) {
        const json = await fetch(url, { headers: { "user-agent": "AzariBot/1.0 (Discord bot)" }, signal: AbortSignal.timeout(12_000) })
          .then((x) => (x.ok ? x.json() : null))
          .catch(() => null);
        const list = (json?.data || []).filter((w) => w?.path && w.purity === "sfw").map((w) => ({ img: w.path, link: w.url || w.short_url || "", res: w.resolution || "", credit: "wallhaven.cc" }));
        hit = { at: Date.now(), list };
        pfCache.set(key, hit);
      }
      if (hit.list.length) return hit.list.splice(Math.floor(Math.random() * hit.list.length), 1)[0]; // never the same one twice in a row
    }
    return null;
  }
  function pfPanelBody() {
    const cfg = PF();
    const e = embed(0xff5fa2)
      .setTitle(cfg.title || t("🎨  Trouve ta PFP et ta bannière", "🎨  Find your PFP and banner"))
      .setDescription(cfg.text || t("Choisis un **thème** et une **couleur** : le bot te trouve une **photo de profil** et une **bannière** qui vont ensemble.\n\n🔄 Pas fan ? Redemande, il y en a des milliers !", "Pick a theme and a colour: you get a matching profile picture and banner."));
    if (/^https?:\/\//.test(cfg.image || "")) e.setImage(cfg.image);
    return { embeds: [e], components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId("pf:go").setLabel(t("Trouver ma PFP", "Find my PFP")).setEmoji("🎨").setStyle(ButtonStyle.Primary))] };
  }
  const pfAny = () => ({ label: t("Peu importe", "Any"), value: "*", emoji: "🎲" });
  const pfOpt = ([value, label]) => {
    const m = label.match(/^(\S+)\s+(.*)$/u);
    return m ? { label: m[2], value, emoji: m[1] } : { label, value };
  };
  async function pfResult(i, theme, colour) {
    const [pfp, banner] = await Promise.all([pfSearch(theme, colour, "pfp"), pfSearch(theme, colour, "banner")]);
    if (!pfp && !banner) return i.editReply({ content: no(t("Je n'ai rien trouvé pour ce choix (ou le site d'images ne répond pas). Essaie un autre thème ou une autre couleur.", "Nothing found for this choice.")), embeds: [], components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId("pf:go").setLabel(t("Changer de style", "Change style")).setEmoji("🎨").setStyle(ButtonStyle.Secondary))] });
    const tName = theme === "*" ? t("tous thèmes", "any theme") : PF_THEMES().find((x) => x[0] === theme)?.[1] || theme;
    const cName = colour === "*" ? t("toutes couleurs", "any colour") : PF_COLOURS().find((x) => x[0] === colour)?.[1] || colour;
    const embeds = [];
    if (pfp) embeds.push(embed(0xff5fa2).setTitle(t("🖼️  Photo de profil", "🖼️  Profile picture")).setURL(pfp.link || null).setImage(pfp.img).setFooter({ text: `${tName} · ${pfp.credit === "wallhaven.cc" ? `${cName} · ` : ""}${pfp.credit}` }));
    if (banner) embeds.push(embed(0x8f63ff).setTitle(t("🌄  Bannière", "🌄  Banner")).setURL(banner.link || null).setImage(banner.img).setFooter({ text: `${tName} · ${cName} · ${banner.credit}` }));
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`pf:more:${theme}:${colour}`).setLabel(t("D'autres", "Others")).setEmoji("🔄").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("pf:go").setLabel(t("Changer de style", "Change style")).setEmoji("🎨").setStyle(ButtonStyle.Secondary)
    );
    return i.editReply({ content: t("-# Appui long sur une image → Enregistrer, puis mets-la dans ton profil Discord.", "-# Long press an image → Save, then set it on your Discord profile."), embeds, components: [row] });
  }
  async function pfButton(i, kind, a, b) {
    if (kind === "go") {
      const body = { content: t("**1/2** · Choisis ton **thème** :", "**1/2** · Pick your **theme**:"), embeds: [], components: [new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId("pf:theme").setPlaceholder(t("🎭 Thème", "🎭 Theme")).addOptions([pfAny(), ...PF_THEMES().map(pfOpt)]))] };
      return i.message?.flags?.has?.(MessageFlags.Ephemeral) ? i.update(body) : i.reply({ ...body, flags: ephemeral });
    }
    if (kind === "theme") {
      const theme = i.values?.[0] || "*";
      const tName = theme === "*" ? t("peu importe", "any") : PF_THEMES().find((x) => x[0] === theme)?.[1] || theme;
      return i.update({ content: t(`**2/2** · Thème : **${tName}** · Choisis ta **couleur** :`, "**2/2** · Pick your **colour**:"), components: [new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(`pf:color:${theme}`).setPlaceholder(t("🎨 Couleur", "🎨 Colour")).addOptions([pfAny(), ...PF_COLOURS().map(pfOpt)]))] });
    }
    if (kind === "color" || kind === "more") {
      await i.update({ content: t("⏳ Je cherche…", "⏳ Looking…"), embeds: [], components: [] }).catch(() => {});
      return pfResult(i, a || "*", kind === "color" ? i.values?.[0] || "*" : b || "*");
    }
  }
  H.pfp = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    const cfg = PF();
    for (const [opt, key] of [["titre", "title"], ["texte", "text"], ["image", "image"]]) {
      const v = i.options.getString(opt);
      if (v !== null) cfg[key] = v === "-" ? "" : v.replace(/\\n/g, "\n").slice(0, 2000);
    }
    save(true);
    const ch = i.options.getChannel("salon") || i.channel;
    const m = await Promise.resolve(ch?.send?.(pfPanelBody())).catch(() => null);
    return reply(i, m ? ok(t(`Panel posté dans ${ch}. Les membres choisissent un thème et une couleur et reçoivent une PFP + une bannière.`, `Panel posted in ${ch}.`)) : no(t("Je n'ai pas pu poster ici.", "I could not post here.")));
  };

  H.indexadmin = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    const sub = i.options.getSubcommand();
    const map = db.cfg.index.roles;
    const lines = () => INDEXES.map((x) => `${x.emoji} **${x.label}** → ${map[x.id] ? `<@&${map[x.id]}>` : t("*aucun rôle*", "*no role*")}  ·  💰 ${db.cfg.index.prices[x.id] || t("*pas de prix*", "*no price*")}  ·  🔒 ${db.cfg.index.cautions[x.id] || t("*pas de caution*", "*no deposit*")}`).join("\n");
    if (sub === "caution") {
      const index = INDEXES.find((x) => x.id === i.options.getString("index"));
      if (!index) return reply(i, no(t("Index inconnu.", "Unknown index.")));
      const value = String(i.options.getString("caution") || "").trim().slice(0, 60);
      if (value) db.cfg.index.cautions[index.id] = value;
      else delete db.cfg.index.cautions[index.id];
      save();
      await i.deferReply({ flags: ephemeral });
      const updated = await refreshIndexPanels(index);
      return i.editReply(ok(`${value ? t(`Caution de ${index.emoji} **${index.label}** : **${value}**.`, `Deposit for ${index.emoji} **${index.label}**: **${value}**.`) : t(`${index.emoji} **${index.label}** n'a plus de caution.`, `${index.emoji} **${index.label}** has no deposit anymore.`)} ${t(`${updated} panel(s) mis à jour.`, `${updated} panel(s) updated.`)}`));
    }
    if (sub === "prix") {
      const index = INDEXES.find((x) => x.id === i.options.getString("index"));
      if (!index) return reply(i, no(t("Index inconnu.", "Unknown index.")));
      const price = String(i.options.getString("prix") || "").trim().slice(0, 60);
      if (price) db.cfg.index.prices[index.id] = price;
      else delete db.cfg.index.prices[index.id];
      save();
      await i.deferReply({ flags: ephemeral });
      const updated = await refreshIndexPanels(index);
      return i.editReply(ok(`${price ? t(`${index.emoji} **${index.label}** coûte maintenant **${price}**.`, `${index.emoji} **${index.label}** now costs **${price}**.`) : t(`${index.emoji} **${index.label}** n'a plus de prix.`, `${index.emoji} **${index.label}** has no price anymore.`)} ${t(`${updated} panel(s) mis à jour.`, `${updated} panel(s) updated.`)}`));
    }
    if (sub === "list") return i.reply({ embeds: [embed(0xf1c40f).setTitle(t("📖  Rôles des index", "📖  Index roles")).setDescription(lines())], flags: ephemeral, allowedMentions: { parse: [] } });
    if (sub === "role") {
      const index = INDEXES.find((x) => x.id === i.options.getString("index"));
      const role = i.options.getRole("role");
      if (!index) return reply(i, no(t("Index inconnu.", "Unknown index.")));
      if (role.id === i.guild.roles.everyone?.id || role.managed) return reply(i, no(t("Ce rôle ne peut pas être utilisé.", "This role cannot be used.")));
      const off = map[index.id] === role.id;
      if (off) delete map[index.id];
      else map[index.id] = role.id;
      save();
      return reply(i, ok(off ? t(`${index.emoji} ${index.label} n'a plus de rôle.`, `${index.emoji} ${index.label} has no role anymore.`) : t(`<@&${role.id}> fait l'index ${index.emoji} **${index.label}**.`, `<@&${role.id}> does the ${index.emoji} **${index.label}** index.`)));
    }
    if (sub === "autorole") {
      await i.deferReply({ flags: ephemeral });
      let made = 0;
      let kept = 0;
      for (const index of INDEXES) {
        const name = `${index.emoji} Index ${index.label}`;
        const auto = db.cfg.index.auto?.[index.id];
        // a role you connected yourself (/indexadmin role) is kept
        const own = map[index.id] && map[index.id] !== auto ? await Promise.resolve(i.guild.roles.fetch?.(map[index.id])).catch(() => null) : null;
        if (own) {
          kept++;
          continue;
        }
        const existing = auto ? await Promise.resolve(i.guild.roles.fetch?.(auto)).catch(() => null) : null;
        if (existing) {
          map[index.id] = existing.id;
          kept++;
          continue;
        }
        try {
          const role = await i.guild.roles.create({ name, color: parseInt(index.c[1].slice(1), 16), mentionable: true, hoist: false, reason: "index roles" });
          (db.cfg.index.auto ||= {})[index.id] = role.id;
          map[index.id] = role.id;
          made++;
        } catch (error) {
          console.error("⚠️ Index role:", error?.message || error);
          save();
          return i.editReply(no(t(`J'ai créé ${made} rôle(s) puis Discord a refusé (il me faut « Gérer les rôles »). Relance la commande après avoir corrigé.`, `I made ${made} role(s) then Discord refused (I need Manage Roles). Run the command again once fixed.`)));
        }
      }
      save();
      return i.editReply({ content: ok(t(`${made} rôle(s) créé(s)${kept ? `, ${kept} déjà là` : ""}. Donne-les aux gens qui font les index :\n${lines()}`, `${made} role(s) made${kept ? `, ${kept} already there` : ""}. Give them to the people who do the indexes:\n${lines()}`)), allowedMentions: { parse: [] } });
    }
    if (sub === "autorole-delete") {
      await i.deferReply({ flags: ephemeral });
      let removed = 0;
      for (const [id, roleId] of Object.entries(db.cfg.index.auto || {})) {
        const role = await Promise.resolve(i.guild.roles.fetch?.(roleId)).catch(() => null);
        if (role) {
          try {
            await role.delete("index roles removed");
            removed++;
          } catch {
            continue;
          }
        }
        if (map[id] === roleId) delete map[id];
        delete db.cfg.index.auto[id];
      }
      save();
      return i.editReply(removed ? ok(t(`${removed} rôle(s) d'index supprimé(s).`, `${removed} index role(s) deleted.`)) : no(t("Aucun rôle créé par le bot à supprimer.", "No role made by the bot to delete.")));
    }
  };

  async function ixOpen(i, id) {
    const index = INDEXES.find((x) => x.id === (id || i.values?.[0]));
    if (!index) return reply(i, no(t("Index inconnu.", "Unknown index.")));
    const guild = i.guild;
    const existing = [...(guild.channels.cache?.values?.() || [])].find((c) => String(c.topic || "").startsWith(`ix-ticket:${i.user.id}:`));
    if (existing) return reply(i, no(t(`Tu as déjà un ticket d'index ouvert : <#${existing.id}>`, `You already have an open index ticket: <#${existing.id}>`)));
    await i.deferReply({ flags: ephemeral });
    const a = db.cfg.apps;
    const allow = [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles];
    const overwrites = [{ id: guild.roles.everyone.id, deny: [P.ViewChannel] }, { id: i.user.id, allow }];
    if (client?.user?.id) overwrites.push({ id: client.user.id, allow: [...allow, P.EmbedLinks, P.ManageChannels] });
    for (const roleId of [a.staffRoleId, ixRole(index)]) if (roleId && guild.roles.cache?.get?.(roleId) && !overwrites.some((o) => o.id === roleId)) overwrites.push({ id: roleId, allow });
    const safe = String(i.user.username || "user").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 18) || "user";
    let channel;
    try {
      channel = await guild.channels.create({ name: `index-${index.id}-${safe}`.slice(0, 90), type: ChannelType.GuildText, parent: a.categoryId || undefined, topic: `ix-ticket:${i.user.id}:${index.id}`, permissionOverwrites: overwrites, reason: "index ticket" });
    } catch (error) {
      console.error("⚠️ Index ticket error:", error?.message || error);
      return i.editReply(no(t("Je n'ai pas pu créer le ticket (il me faut « Gérer les salons »).", "I could not create the ticket (I need Manage Channels).")));
    }
    db.indexStats.opened = (db.indexStats.opened || 0) + 1;
    save();
    const e = embed(0xf1c40f)
      .setTitle(`${index.emoji}  Index ${index.label}${db.cfg.index.prices[index.id] ? `  ·  ${db.cfg.index.prices[index.id]}` : ""}`)
      .setDescription(t(`<@${i.user.id}> veut l'index **${index.emoji} ${index.label}**.\n\nExplique ce qu'il te manque et ton pseudo Roblox : le staff te répond ici.`, `<@${i.user.id}> wants the **${index.emoji} ${index.label}** index.\n\nExplain what you are missing and your Roblox username: staff answers here.`))
      .addFields(...(db.cfg.index.cautions[index.id] ? [{ name: t("🔒  Caution", "🔒  Deposit"), value: `**${db.cfg.index.cautions[index.id]}**` }] : []), { name: t("🚨  Anti-arnaque", "🚨  Anti-scam"), value: t("Ne donne **rien** en dehors de ce ticket.", "Give **nothing** outside this ticket.") });
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("ix:done").setLabel(t("Index terminé", "Index done")).setEmoji("✅").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId("ix:close").setLabel(t("Fermer le ticket", "Close the ticket")).setEmoji("🔒").setStyle(ButtonStyle.Secondary)
    );
    const ping = ixRole(index) || a.staffRoleId;
    await channel.send({ content: `<@${i.user.id}>${ping ? ` <@&${ping}>` : ""}`, embeds: [e], components: [row], allowedMentions: { users: [i.user.id], roles: ping ? [ping] : [] } });
    await log(guild, `📖 **Index ${index.label}**  ·  <@${i.user.id}>  ·  <#${channel.id}>`, 0xf1c40f, "ticket");
    return i.editReply(ok(t(`Ticket créé : <#${channel.id}>`, `Ticket created: <#${channel.id}>`)));
  }
  async function ixDone(i) {
    const info = ixTicketOf(i.channel);
    if (!info) return reply(i, no(t("Ce n'est pas un ticket d'index.", "This is not an index ticket.")));
    if (!ixCanHandle(i.member, info.index)) return reply(i, no(t("Seuls le staff et les gens qui font cet index peuvent le marquer comme terminé.", "Only staff and the people who do this index can mark it as done.")));
    db.indexStats.done = (db.indexStats.done || 0) + 1;
    addStat(i.user.id, "ix");
    save();
    await i.reply({ content: t(`✅ **Index ${info.index?.label || ""} terminé** pour <@${info.userId}> ! Merci 🙏 Tu peux fermer le ticket.`, `✅ **${info.index?.label || ""} index done** for <@${info.userId}>! Thanks 🙏 You can close the ticket.`), allowedMentions: { users: [info.userId] } });
    await log(i.guild, `✅ **Index ${info.index?.label || ""}**  ·  <@${info.userId}>  ·  ${t("terminé par", "done by")} <@${i.user.id}>`, 0x57f287, "ticket");
  }
  async function ixClose(i) {
    const info = ixTicketOf(i.channel);
    if (!info) return reply(i, no(t("Ce n'est pas un ticket d'index.", "This is not an index ticket.")));
    if (i.user.id !== info.userId && !ixCanHandle(i.member, info.index)) return reply(i, no(t("Seule la personne ou le staff peut fermer ce ticket.", "Only the person or staff can close this ticket.")));
    await i.deferUpdate().catch(() => {});
    await log(i.guild, `🔒 **Index ${info.index?.label || ""}**  ·  <@${info.userId}>  ·  ${t("fermé par", "closed by")} <@${i.user.id}>`, 0x747f8d, "ticket");
    await saveTranscript(i.channel, i.user).catch(() => false);
    delete db.idle[i.channel.id];
    await i.channel.delete("index ticket closed").catch((error) => console.error("⚠️ Could not delete the ticket:", error?.message || error));
  }

  /* ---------- cross-trade: item for item. A middleman takes the ticket, receives both items, hands each over ---------- */
  const ctPhase = (c) => {
    if (c.state === "cancelled") return "cancelled";
    if (!c.b) return "partner";
    if (!(c.confA && c.confB)) return "offers";
    if (!c.mm) return "waiting_mm";
    if (!(c.recvA && c.recvB)) return "deposit";
    if (!(c.delA && c.delB)) return "delivery";
    return "done";
  };
  const ctFinal = (c) => ["done", "cancelled"].includes(ctPhase(c));
  const ctParty = (c, id) => id === c.a || id === c.b;
  const ctSide = (c, id) => (id === c.a ? "A" : id === c.b ? "B" : null);
  /* The middlemen: the holders of the middleman role (given by the applications), and the staff. */
  /* The values of a trade (lowest first). The middlemen of a value, and of the higher ones, can take its tickets. */
  /* emoji and colour of the role made for each starting value */
  const CT_ROLE_LOOK = { less: ["🪙", 0x2ecc71], more: ["💵", 0x3498db], color: ["💰", 0x9b59b6], dragon: ["💎", 0xe67e22], og: ["👑", 0xf1c40f] };
  const ctCats = () => {
    if (!Array.isArray(db.cfg.cross.cats) || !db.cfg.cross.cats.length) db.cfg.cross.cats = CROSS_VALUES();
    return db.cfg.cross.cats;
  };
  const ctCat = (c) => ctCats().find((x) => x.id === c?.cat) || null;
  /* Roles that can take a ticket of this value. Nobody set for it or above: the general middleman role. */
  const ctRolesFor = (c) => {
    const k = ctCats().findIndex((x) => x.id === c?.cat);
    const roles = k < 0 ? [] : [...new Set(ctCats().slice(k).flatMap((x) => x.roles))];
    return roles.length ? roles : [db.cfg.apps.mmRoleId].filter(Boolean);
  };
  const ctCanClaim = (member, c) => appStaff(member) || ctRolesFor(c).some((id) => member?.roles?.cache?.has?.(id));
  /* Who is called when both offers are confirmed: the middlemen of that value. */
  const ctPingRoles = (c) => {
    const own = ctCat(c)?.roles || [];
    if (own.length) return own;
    const other = ctRolesFor(c);
    return other.length ? other : [db.cfg.apps.staffRoleId].filter(Boolean);
  };

  H.crosstrade = async (i) => {
    if (need_perm(i, P.ManageGuild)) return;
    const sub = i.options.getSubcommand();
    const cats = ctCats();
    const view = (note) => {
      const e = embed(0x19c7a0)
        .setTitle(t("🔁  Valeurs de cross-trade", "🔁  Cross-trade values"))
        .setDescription(cats.length ? cats.map((x, k) => `**${k + 1}.** ${x.label}\n└ ${t("middleman", "middleman")} : ${x.roles.length ? x.roles.map((id) => `<@&${id}>`).join(" ") : t("*aucun rôle*", "*no role*")}`).join("\n") : t("*Aucune valeur.* `/crosstrade reset` remet les 5 de départ.", "*No value.* `/crosstrade reset` puts the 5 starting ones back."))
        .setFooter({ text: t("De la plus petite à la plus grande. Un middleman d'une valeur plus haute peut aussi prendre les plus petites.", "From the smallest to the biggest. A middleman of a higher value can also take the smaller ones.") });
      return i.reply({ content: note || undefined, embeds: [e], flags: ephemeral, allowedMentions: { parse: [] } });
    };
    if (sub === "list") return view();
    if (sub === "reset") {
      db.cfg.cross.cats = CROSS_VALUES();
      save();
      return reply(i, ok(t("Les 5 valeurs de départ sont remises (sans rôle).", "The 5 starting values are back (without roles).")));
    }
    if (sub === "autorole") {
      await i.deferReply({ flags: ephemeral });
      let made = 0;
      let kept = 0;
      for (const [k, cat] of cats.entries()) {
        const look = CT_ROLE_LOOK[cat.id] || ["🔁", [0x19c7a0, 0x1abc9c, 0x3498db][k % 3]];
        const name = `${look[0]} MM · ${cat.label}`.slice(0, 100);
        const existing = cat.autoRole ? await Promise.resolve(i.guild.roles.fetch?.(cat.autoRole)).catch(() => null) : null;
        if (existing) {
          if (existing.name !== name) await existing.edit?.({ name, reason: "cross-trade roles" }).catch(() => {});
          if (!cat.roles.includes(existing.id)) cat.roles.push(existing.id);
          kept++;
          continue;
        }
        if (cat.autoRole) cat.roles = cat.roles.filter((id) => id !== cat.autoRole); // the old role was deleted by hand
        try {
          const role = await i.guild.roles.create({ name, color: look[1], mentionable: true, hoist: false, reason: "cross-trade roles" });
          cat.autoRole = role.id;
          if (!cat.roles.includes(role.id)) cat.roles.push(role.id);
          made++;
        } catch (error) {
          console.error("⚠️ Cross-trade role:", error?.message || error);
          save();
          return i.editReply(no(t(`J'ai créé ${made} rôle(s) puis Discord a refusé (il me faut « Gérer les rôles »). Relance la commande après avoir corrigé.`, `I made ${made} role(s) then Discord refused (I need Manage Roles). Run the command again once fixed.`)));
        }
      }
      save();
      const lines = cats.map((x, k) => `**${k + 1}.** ${x.label} → ${x.autoRole ? `<@&${x.autoRole}>` : "—"}`).join("\n");
      return i.editReply({ content: ok(t(`${made} rôle(s) créé(s)${kept ? `, ${kept} déjà là` : ""}. Donne ces rôles à tes middlemen :\n${lines}`, `${made} role(s) made${kept ? `, ${kept} already there` : ""}. Give these roles to your middlemen:\n${lines}`)), allowedMentions: { parse: [] } });
    }
    if (sub === "autorole-delete") {
      await i.deferReply({ flags: ephemeral });
      let removed = 0;
      for (const cat of cats) {
        if (!cat.autoRole) continue;
        const role = await Promise.resolve(i.guild.roles.fetch?.(cat.autoRole)).catch(() => null);
        if (role) {
          try {
            await role.delete("cross-trade roles removed");
            removed++;
          } catch {
            continue; // kept: maybe the bot is too low; try again later
          }
        }
        cat.roles = cat.roles.filter((id) => id !== cat.autoRole);
        delete cat.autoRole;
      }
      save();
      return i.editReply(removed ? ok(t(`${removed} rôle(s) de cross-trade supprimé(s).`, `${removed} cross-trade role(s) deleted.`)) : no(t("Aucun rôle créé par le bot à supprimer.", "No role made by the bot to delete.")));
    }
    if (sub === "add") {
      if (cats.length >= 25) return reply(i, no(t("25 valeurs maximum.", "25 values maximum.")));
      const label = String(i.options.getString("nom") || "").trim().slice(0, 90);
      if (!label) return reply(i, no(t("Écris un nom.", "Write a name.")));
      cats.push({ id: `v${Date.now().toString(36)}${cats.length}`, label, roles: [] });
      save();
      return view(ok(t("Valeur ajoutée.", "Value added.")));
    }
    const cat = cats[i.options.getInteger("numero") - 1];
    if (!cat) return reply(i, no(t("Ce numéro n'existe pas. Regarde `/crosstrade list`.", "This number does not exist. See `/crosstrade list`.")));
    if (sub === "role") {
      const role = i.options.getRole("role");
      if (role.id === i.guild.roles.everyone?.id || role.managed) return reply(i, no(t("Ce rôle ne peut pas être un rôle middleman.", "This role cannot be a middleman role.")));
      const added = toggle(cat.roles, role.id);
      save();
      return view(ok(added ? t(`<@&${role.id}> est middleman pour **${cat.label}**.`, `<@&${role.id}> is a middleman for **${cat.label}**.`) : t(`<@&${role.id}> n'est plus middleman pour **${cat.label}**.`, `<@&${role.id}> is no longer a middleman for **${cat.label}**.`)));
    }
    if (sub === "rename") {
      const label = String(i.options.getString("nom") || "").trim().slice(0, 90);
      if (!label) return reply(i, no(t("Écris un nom.", "Write a name.")));
      cat.label = label;
      save();
      return view(ok(t("Valeur renommée.", "Value renamed.")));
    }
    if (sub === "remove") {
      if (cats.length <= 1) return reply(i, no(t("Il faut garder au moins une valeur.", "At least one value must stay.")));
      cats.splice(cats.indexOf(cat), 1);
      save();
      return view(ok(t("Valeur retirée.", "Value removed.")));
    }
  };

  const ctTicketOf = (channel) => db.crosstrades[channel?.id] || null;

  const ctBtn = (id, label, style, emoji, disabled = false) => new ButtonBuilder().setCustomId(`ct:${id}`).setLabel(String(label).slice(0, 80)).setStyle(style).setEmoji(emoji).setDisabled(disabled);

  /* The card: both offers side by side, who confirmed, the middleman, the next step, the buttons that fit the step. */
  function ctBody(c) {
    const phase = ctPhase(c);
    const side = (who) => {
      const id = c[who === "A" ? "a" : "b"];
      if (!id) return t("⏳ En attente de l'autre personne…", "⏳ Waiting for the other person…");
      const give = c[`give${who}`];
      const conf = c[`conf${who}`];
      const got = c[`recv${who}`] ? t("📥 reçu par le middleman", "📥 received by the middleman") : "";
      const sent = c[`del${who}`] ? t("📤 remis à l'autre", "📤 handed over") : "";
      return [`<@${id}>`, give ? `📦 ${give}` : t("📦 *offre pas encore écrite*", "📦 *offer not written yet*"), c[`roblox${who}`] ? `🎮 ${c[`roblox${who}`]}` : "", conf ? t("✅ confirmé", "✅ confirmed") : t("⏳ pas confirmé", "⏳ not confirmed"), got, sent].filter(Boolean).join("\n");
    };
    const next = {
      partner: t("👤 Ajoute la personne avec qui tu échanges (bouton ci-dessous).", "👤 Add the person you trade with (button below)."),
      offers: t("📦 Chacun écrit **son offre** (bouton *Mon offre*), puis les deux appuient sur **✅ Je confirme**.", "📦 Each person writes **their offer** (*My offer* button), then both press **✅ I confirm**."),
      waiting_mm: t("🛡️ Offres confirmées. En attente d'un **middleman** : les middlemen et le staff sont prévenus.", "🛡️ Offers confirmed. Waiting for a **middleman**: middlemen and staff were notified."),
      deposit: t(`📤 Chacun **remet son objet à ${c.mm ? `<@${c.mm}>` : "le middleman"}** en jeu. Le middleman coche la réception ci-dessous.`, `📤 Each person **hands their item to ${c.mm ? `<@${c.mm}>` : "the middleman"}** in the game. The middleman ticks the reception below.`),
      delivery: t("📥 Le middleman **remet chaque objet** à l'autre personne, puis coche la livraison.", "📥 The middleman **hands each item over** to the other person, then ticks the delivery."),
      done: t("🎉 **Cross-trade terminé !** Merci à vous.", "🎉 **Cross-trade completed!** Thank you both."),
      cancelled: t("✖️ **Cross-trade annulé.**", "✖️ **Cross-trade cancelled.**") + (c.recvA || c.recvB ? t(`\n⚠️ Des objets ont été reçus : ${c.mm ? `<@${c.mm}>` : "le middleman"} doit les **rendre** à leur propriétaire.`, `\n⚠️ Items were received: ${c.mm ? `<@${c.mm}>` : "the middleman"} must **give them back** to their owners.`) : ""),
    }[phase];
    const steps = [t("Offres", "Offers"), t("Confirmation", "Confirm"), t("Middleman", "Middleman"), t("Dépôt", "Deposit"), t("Livraison", "Delivery")];
    const order = ["partner", "offers", "waiting_mm", "deposit", "delivery", "done"];
    const at = phase === "cancelled" ? -1 : Math.max(0, order.indexOf(phase) - 1);
    const progress = steps.map((name, n) => `${phase === "done" || n < at ? "✅" : n === at ? "▶️" : "▫️"} ${name}`).join("  ·  ");
    const e = embed(phase === "done" ? 0x57f287 : phase === "cancelled" ? 0xed4245 : c.frozen ? 0x3498db : 0x19c7a0)
      .setTitle(`🔁  Cross-trade #${c.n}`)
      .setDescription(`${c.frozen ? `${t("🧊  **GELÉ** : un litige est ouvert, le staff va décider.", "🧊  **FROZEN**: a dispute is open, staff will decide.")}\n\n` : ""}${next}${phase === "done" ? `\n${t("⭐ Laisse un vouch avec `/vouch`", "⭐ Leave a vouch with `/vouch`")}${vouchChannelId() ? ` → <#${vouchChannelId()}>` : ""}` : ""}\n\n${progress}`)
      .addFields(
        { name: t("👤  Partie A", "👤  Side A"), value: side("A"), inline: true },
        { name: t("👤  Partie B", "👤  Side B"), value: side("B"), inline: true },
        ...(ctCat(c) ? [{ name: t("💎  Valeur du trade", "💎  Value of the trade"), value: `**${ctCat(c).label}**${ctCat(c).roles.length ? `\n${t("middleman", "middleman")} : ${ctCat(c).roles.map((id) => `<@&${id}>`).join(" ")}` : ""}`, inline: false }] : []),
        { name: t("🛡️  Middleman", "🛡️  Middleman"), value: c.mm ? `<@${c.mm}>\n${t("✅ **annoncé et légitime**", "✅ **announced and legitimate**")}` : t("⏳ pas encore pris en charge", "⏳ not taken yet"), inline: false },
        { name: t("🚨  Anti-arnaque", "🚨  Anti-scam"), value: t("Seul le middleman **annoncé ici** est légitime. Ne donne **rien** à quelqu'un d'autre ni en dehors de ce ticket.", "Only the middleman **announced here** is legitimate. Give **nothing** to anyone else or outside this ticket."), inline: false }
      )
      .setFooter({ text: `Azari  ·  Cross-trade #${c.n}` });
    const rows = [];
    if (!ctFinal(c)) {
      const locked = ["waiting_mm", "deposit", "delivery"].includes(phase);
      const r1 = [];
      if (phase === "partner") r1.push(ctBtn("add", t("Ajouter l'autre personne", "Add the other person"), ButtonStyle.Primary, "➕"));
      else r1.push(ctBtn("offer", t("Mon offre", "My offer"), ButtonStyle.Primary, "📦", locked || c.frozen), ctBtn("confirm", t("Je confirme", "I confirm"), ButtonStyle.Success, "✅", locked || c.frozen));
      r1.push(ctBtn("cancel", t("Annuler", "Cancel"), ButtonStyle.Danger, "✖️"), c.frozen ? ctBtn("unfreeze", t("Dégeler (staff)", "Unfreeze (staff)"), ButtonStyle.Secondary, "🧊") : ctBtn("freeze", t("Appeler le staff", "Call staff"), ButtonStyle.Danger, "🚨"));
      rows.push(new ActionRowBuilder().addComponents(r1));
      const r2 = [];
      if (!c.mm) r2.push(ctBtn("claim", t("Prendre en charge", "Take this ticket"), ButtonStyle.Secondary, "🛡️", phase !== "waiting_mm" || c.frozen));
      else {
        r2.push(ctBtn("release", t("Se retirer", "Step down"), ButtonStyle.Secondary, "↩️"));
        const tick = (key, label, emoji) => ctBtn(key, label, c[key] ? ButtonStyle.Success : ButtonStyle.Secondary, emoji, c.frozen);
        if (phase === "deposit") r2.push(tick("recvA", t("Reçu de A", "Got from A"), "📥"), tick("recvB", t("Reçu de B", "Got from B"), "📥"));
        if (phase === "delivery") r2.push(tick("delA", t("Remis à A", "Gave to A"), "📤"), tick("delB", t("Remis à B", "Gave to B"), "📤"));
      }
      rows.push(new ActionRowBuilder().addComponents(r2));
    } else rows.push(new ActionRowBuilder().addComponents(ctBtn("close", t("Fermer le ticket", "Close the ticket"), ButtonStyle.Secondary, "🔒")));
    return { embeds: [e], components: rows };
  }

  /* Shows the new state of the card: edits the message the click came from, or fetches it. */
  async function ctPush(i, c, ack) {
    const body = ctBody(c);
    if (i.isFromMessage?.() && i.message?.id === c.msgId) return i.update(body);
    const message = await i.channel.messages?.fetch?.(c.msgId).catch(() => null);
    await message?.edit?.(body).catch(() => {});
    if (ack !== undefined && !i.replied && !i.deferred) await i.reply({ content: ack, flags: ephemeral });
  }
  const ctSay = (i, text, mentions = []) => i.channel.send({ content: text, allowedMentions: { users: mentions, roles: [] } }).catch(() => {});
  const ctNeed = (i, c) => {
    if (!c) { reply(i, no(t("Ce n'est pas un ticket de cross-trade.", "This is not a cross-trade ticket."))); return false; }
    return true;
  };

  /* The panel button: a private ticket for the person. */
  const ctExisting = (i) => [...(i.guild.channels.cache?.values?.() || [])].find((c) => String(c.topic || "").startsWith(`ct-ticket:${i.user.id}`));
  /* The panel button. With categories, the person first picks one in a menu. */
  async function ctOpen(i, catId = "") {
    const guild = i.guild;
    const existing = ctExisting(i);
    const already = no(t(`Tu as déjà un cross-trade ouvert : ${existing}`, `You already have an open cross-trade: ${existing}`));
    const picked = i.isStringSelectMenu?.();
    if (existing) return picked ? i.update({ content: already, components: [] }) : reply(i, already);
    if (ctCats().length && !picked) {
      const menu = new StringSelectMenuBuilder().setCustomId("ct:cat").setPlaceholder(t("Choisis la valeur", "Pick the value")).addOptions(ctCats().map((x) => ({ label: x.label.slice(0, 100), value: x.id })));
      return i.reply({ flags: ephemeral, content: t("💎 **Quelle est la valeur du trade ?**", "💎 **What is the value of the trade?**"), components: [new ActionRowBuilder().addComponents(menu)] });
    }
    const cat = ctCats().find((x) => x.id === catId) || null;
    if (picked && !cat) return i.update({ content: no(t("Cette valeur n'existe plus. Rappuie sur le bouton du panel.", "This value no longer exists. Press the panel button again.")), components: [] });
    if (picked) {
      await i.update({ content: t("⏳ Création du ticket…", "⏳ Creating the ticket…"), components: [] });
      i.editReply = i.editReply || (async () => {});
    } else await i.deferReply({ flags: ephemeral });
    const a = db.cfg.apps;
    const allow = [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles];
    const overwrites = [{ id: guild.roles.everyone.id, deny: [P.ViewChannel] }, { id: i.user.id, allow }];
    if (client?.user?.id) overwrites.push({ id: client.user.id, allow: [...allow, P.EmbedLinks, P.ManageChannels, P.ManageRoles] });
    // with a category: its middlemen and the higher ones see the ticket; without: the single middleman role
    const mmRoles = ctRolesFor({ cat: cat?.id || "" });
    for (const roleId of [a.staffRoleId, ...mmRoles]) if (roleId && guild.roles.cache?.get?.(roleId) && !overwrites.some((o) => o.id === roleId)) overwrites.push({ id: roleId, allow });
    const safe = String(i.user.username || "user").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 18) || "user";
    const n = (db.crossStats.opened || 0) + 1;
    let channel;
    try {
      channel = await guild.channels.create({ name: `crosstrade-${n}-${safe}`.slice(0, 90), type: ChannelType.GuildText, parent: a.categoryId || undefined, topic: `ct-ticket:${i.user.id}`, permissionOverwrites: overwrites, reason: "cross-trade" });
    } catch (error) {
      console.error("⚠️ Cross-trade ticket error:", error?.message || error);
      return i.editReply(no(t("Je n'ai pas pu créer le ticket (il me faut « Gérer les salons »).", "I could not create the ticket (I need Manage Channels).")));
    }
    db.crossStats.opened = n;
    const c = { n, a: i.user.id, nameA: i.member?.displayName || i.user.username, b: "", nameB: "", giveA: "", giveB: "", robloxA: "", robloxB: "", confA: false, confB: false, mm: "", mmName: "", recvA: false, recvB: false, delA: false, delB: false, frozen: false, state: "open", msgId: "", at: Date.now(), cat: cat?.id || "" };
    db.crosstrades[channel.id] = c;
    const message = await channel.send({ content: `<@${i.user.id}>`, ...ctBody(c), allowedMentions: { users: [i.user.id] } });
    c.msgId = message?.id || "";
    save(true);
    await log(guild, `🔁 **Cross-trade #${n}**  ·  <@${i.user.id}>  ·  ${channel}`, 0x19c7a0, "ticket");
    return i.editReply({ content: ok(t(`Cross-trade créé : ${channel}`, `Cross-trade created: ${channel}`)), components: [] });
  }

  /* A adds the other person (a member menu: no typing of an @mention). */
  async function ctAdd(i) {
    const c = ctTicketOf(i.channel);
    if (!ctNeed(i, c)) return;
    if (i.user.id !== c.a) return reply(i, no(t("Seule la personne qui a ouvert le ticket ajoute l'autre.", "Only the person who opened the ticket adds the other one.")));
    if (ctPhase(c) !== "partner") return reply(i, no(t("L'autre personne est déjà ajoutée.", "The other person is already added.")));
    return i.reply({ flags: ephemeral, content: t("👤 **Avec qui échanges-tu ?** Choisis la personne dans la liste.", "👤 **Who do you trade with?** Pick the person in the list."), components: [new ActionRowBuilder().addComponents(new UserSelectMenuBuilder().setCustomId("ct:pick").setPlaceholder(t("Cherche un membre", "Search a member")).setMinValues(1).setMaxValues(1))] });
  }
  async function ctPick(i) {
    const c = ctTicketOf(i.channel);
    if (!c) return i.update({ content: no(t("Ce n'est pas un ticket de cross-trade.", "This is not a cross-trade ticket.")), components: [] });
    const fail = (text) => i.update({ content: no(text), components: i.message?.components || [] });
    if (i.user.id !== c.a || ctPhase(c) !== "partner") return i.update({ content: no(t("Impossible pour le moment.", "Not possible right now.")), components: [] });
    const id = i.values?.[0];
    if (!id) return;
    if (id === c.a) return fail(t("Tu ne peux pas échanger avec toi-même.", "You cannot trade with yourself."));
    const person = await i.guild.members.fetch(id).catch(() => null);
    if (!person || person.user?.bot) return fail(t("Je ne trouve pas cette personne (les bots ne sont pas autorisés).", "I could not find that person (bots are not allowed)."));
    await i.channel.permissionOverwrites.edit(id, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true });
    c.b = id;
    c.nameB = person.displayName || person.user?.username || "B";
    save(true);
    await i.update({ content: ok(t(`<@${id}> est ajouté.`, `<@${id}> is added.`)), components: [] });
    const card = await i.channel.messages?.fetch?.(c.msgId).catch(() => null);
    await card?.edit?.(ctBody(c)).catch(() => {});
    await ctSay(i, t(`<@${id}> tu es invité à un cross-trade avec <@${c.a}>. Écris **ton offre** avec le bouton *Mon offre* !`, `<@${id}> you are invited to a cross-trade with <@${c.a}>. Write **your offer** with the *My offer* button!`), [id]);
  }

  /* Each person writes what they give (and their Roblox name, to find them in the game). */
  async function ctOffer(i) {
    const c = ctTicketOf(i.channel);
    if (!ctNeed(i, c)) return;
    if (!ctParty(c, i.user.id)) return reply(i, no(t("Réservé aux deux personnes du cross-trade.", "Only for the two people of the cross-trade.")));
    if (ctPhase(c) !== "offers" || c.frozen) return reply(i, no(t("Les offres ne peuvent plus être modifiées.", "Offers can no longer be changed.")));
    const who = ctSide(c, i.user.id);
    const modal = new ModalBuilder().setCustomId("ct:m:offer").setTitle(t("Mon offre", "My offer"));
    modal.addComponents(
      new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId("give").setLabel(t("Ce que tu donnes", "What you give")).setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(300).setValue(c[`give${who}`] || "")),
      new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId("roblox").setLabel(t("Ton pseudo Roblox", "Your Roblox username")).setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(60).setValue(c[`roblox${who}`] || ""))
    );
    return i.showModal(modal);
  }
  async function ctOfferSubmit(i) {
    const c = ctTicketOf(i.channel);
    if (!ctNeed(i, c)) return;
    if (!ctParty(c, i.user.id) || ctPhase(c) !== "offers" || c.frozen) return reply(i, no(t("Impossible pour le moment.", "Not possible right now.")));
    const who = ctSide(c, i.user.id);
    const give = i.fields.getTextInputValue("give").trim().slice(0, 300);
    const roblox = i.fields.getTextInputValue("roblox").trim().slice(0, 60);
    if (!give || !roblox) return reply(i, no(t("Écris ton offre et ton pseudo Roblox.", "Write your offer and your Roblox username.")));
    const changed = c[`give${who}`] && (c[`give${who}`] !== give);
    c[`give${who}`] = give;
    c[`roblox${who}`] = roblox;
    const hadConf = c.confA || c.confB;
    c.confA = false; // any change means both look at it again
    c.confB = false;
    save(true);
    await ctPush(i, c, ok(t("Offre enregistrée.", "Offer saved.")));
    if (changed || hadConf) await ctSay(i, t(`✏️ <@${i.user.id}> a modifié son offre : **les confirmations sont remises à zéro**, relisez et confirmez à nouveau.`, `✏️ <@${i.user.id}> changed their offer: **confirmations are reset**, read again and confirm again.`), [i.user.id]);
  }
  async function ctConfirm(i) {
    const c = ctTicketOf(i.channel);
    if (!ctNeed(i, c)) return;
    if (!ctParty(c, i.user.id)) return reply(i, no(t("Réservé aux deux personnes du cross-trade.", "Only for the two people of the cross-trade.")));
    if (ctPhase(c) !== "offers" || c.frozen) return reply(i, no(t("Rien à confirmer pour le moment.", "Nothing to confirm right now.")));
    if (!c.giveA || !c.giveB) return reply(i, no(t("Les deux offres doivent d'abord être écrites.", "Both offers must be written first.")));
    const who = ctSide(c, i.user.id);
    c[`conf${who}`] = true;
    save(true);
    const both = c.confA && c.confB;
    await i.update(ctBody(c));
    if (both) {
      const ping = ctPingRoles(c);
      await i.channel.send({ content: t(`✅ Les deux offres sont confirmées. ${ping.length ? ping.map((id) => `<@&${id}>`).join(" ") : "Un middleman"} : qui prend ce cross-trade en charge ?`, `✅ Both offers are confirmed. ${ping.length ? ping.map((id) => `<@&${id}>`).join(" ") : "A middleman"}: who takes this cross-trade?`), allowedMentions: { roles: ping } }).catch(() => {});
    }
  }

  /* A middleman (holder of the middleman role, or staff) takes the ticket: announced in the card. */
  async function ctClaim(i) {
    const c = ctTicketOf(i.channel);
    if (!ctNeed(i, c)) return;
    if (!ctCanClaim(i.member, c)) return reply(i, no(ctCat(c) ? t(`Seuls les middlemen de cette valeur (**${ctCat(c).label}** ou plus haut) et le staff peuvent prendre ce cross-trade.`, `Only the middlemen of this value (**${ctCat(c).label}** or higher) and staff can take this cross-trade.`) : t("Seuls les middlemen et le staff peuvent prendre un cross-trade en charge.", "Only middlemen and staff can take a cross-trade.")));
    if (ctParty(c, i.user.id)) return reply(i, no(t("Tu ne peux pas être middleman de ton propre échange.", "You cannot be the middleman of your own trade.")));
    if (c.mm) return reply(i, no(t(`<@${c.mm}> a déjà pris ce cross-trade en charge.`, `<@${c.mm}> already took this cross-trade.`)));
    if (ctPhase(c) !== "waiting_mm" || c.frozen) return reply(i, no(t("Impossible pour le moment.", "Not possible right now.")));
    await i.channel.permissionOverwrites.edit(i.user.id, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true }).catch(() => {});
    c.mm = i.user.id;
    c.mmName = i.member?.displayName || i.user.username;
    save(true);
    await i.update(ctBody(c));
    await ctSay(i, t(`🛡️ <@${i.user.id}> prend ce cross-trade en charge : **il est le seul middleman légitime de ce ticket**.`, `🛡️ <@${i.user.id}> takes this cross-trade: **he is the only legitimate middleman of this ticket**.`), [i.user.id]);
    await log(i.guild, `🛡️ **Cross-trade #${c.n}**  ·  ${t("pris en charge par", "taken by")} <@${i.user.id}>`, 0x19c7a0, "ticket");
  }
  async function ctRelease(i) {
    const c = ctTicketOf(i.channel);
    if (!ctNeed(i, c)) return;
    if (!c.mm) return reply(i, no(t("Aucun middleman à retirer.", "No middleman to remove.")));
    if (i.user.id !== c.mm && !appStaff(i.member)) return reply(i, no(t("Seuls le middleman ou le staff peuvent le retirer.", "Only the middleman or staff can remove him.")));
    if ((c.recvA || c.recvB) && !appStaff(i.member)) return reply(i, no(t("Des objets sont déjà chez le middleman : le staff doit reprendre la main.", "Items are already with the middleman: staff has to take over.")));
    const old = c.mm;
    c.mm = "";
    c.mmName = "";
    c.recvA = c.recvB = c.delA = c.delB = false;
    save(true);
    await i.update(ctBody(c));
    await ctSay(i, t(`↩️ <@${old}> n'est plus le middleman de ce ticket. Un autre middleman peut le prendre en charge.`, `↩️ <@${old}> is no longer the middleman of this ticket. Another middleman can take it.`), []);
  }

  /* The middleman ticks what he received and what he handed over. */
  async function ctTick(i, key) {
    const c = ctTicketOf(i.channel);
    if (!ctNeed(i, c)) return;
    if (i.user.id !== c.mm && !appStaff(i.member)) return reply(i, no(t("Seul le middleman du ticket peut cocher ça.", "Only the middleman of this ticket can tick this.")));
    if (c.frozen) return reply(i, no(t("Le ticket est gelé : le staff décide.", "The ticket is frozen: staff decides.")));
    const phase = ctPhase(c);
    const ok1 = (phase === "deposit" && (key === "recvA" || key === "recvB")) || (phase === "delivery" && (key === "delA" || key === "delB"));
    if (!ok1) return reply(i, no(t("Pas possible à cette étape.", "Not possible at this step.")));
    c[key] = !c[key];
    save(true);
    const after = ctPhase(c);
    await i.update(ctBody(c));
    const who = key.endsWith("A") ? c.a : c.b;
    if (key.startsWith("recv") && c[key]) await ctSay(i, t(`📥 Le middleman a **reçu l'objet de** <@${who}>.`, `📥 The middleman **received the item from** <@${who}>.`), []);
    if (key.startsWith("recv") && c.recvA && c.recvB && after === "delivery") await ctSay(i, t(`✅ Les deux objets sont chez <@${c.mm}>. Il va maintenant les remettre.`, `✅ Both items are with <@${c.mm}>. He will now hand them over.`), []);
    if (key.startsWith("del") && c[key]) await ctSay(i, t(`📤 L'objet a été **remis à** <@${who}>.`, `📤 The item was **handed to** <@${who}>.`), []);
    if (after === "done") {
      db.crossStats.done = (db.crossStats.done || 0) + 1;
      addStat(c.mm, "ct");
      save(true);
      await ctSay(i, t(`🎉 **Cross-trade #${c.n} terminé** entre <@${c.a}> et <@${c.b}> ! Merci à <@${c.mm}>.`, `🎉 **Cross-trade #${c.n} completed** between <@${c.a}> and <@${c.b}>! Thanks to <@${c.mm}>.`), []);
      await log(i.guild, `🎉 **Cross-trade #${c.n}**  ·  <@${c.a}> ⇄ <@${c.b}>  ·  ${t("middleman", "middleman")} <@${c.mm}>`, 0x57f287, "ticket");
    }
  }

  async function ctCancel(i) {
    const c = ctTicketOf(i.channel);
    if (!ctNeed(i, c)) return;
    const priv = i.user.id === c.mm || appStaff(i.member);
    if (!ctParty(c, i.user.id) && !priv) return reply(i, no(t("Réservé aux personnes du cross-trade, au middleman et au staff.", "Only for the people of the cross-trade, the middleman and staff.")));
    if (ctFinal(c)) return reply(i, no(t("C'est déjà terminé.", "It is already over.")));
    if ((c.recvA || c.recvB) && !priv) return reply(i, no(t("Des objets sont déjà chez le middleman : lui ou le staff doit annuler.", "Items are already with the middleman: he or staff has to cancel.")));
    c.state = "cancelled";
    save(true);
    await i.update(ctBody(c));
    await ctSay(i, t(`✖️ <@${i.user.id}> a annulé le cross-trade.${c.recvA || c.recvB ? " Le middleman rend les objets reçus." : ""}`, `✖️ <@${i.user.id}> cancelled the cross-trade.${c.recvA || c.recvB ? " The middleman gives back the items received." : ""}`), []);
    await log(i.guild, `✖️ **Cross-trade #${c.n}**  ·  ${t("annulé par", "cancelled by")} <@${i.user.id}>`, 0xed4245, "ticket");
  }
  async function ctFreeze(i, on) {
    const c = ctTicketOf(i.channel);
    if (!ctNeed(i, c)) return;
    if (ctFinal(c)) return reply(i, no(t("C'est déjà terminé.", "It is already over.")));
    if (on && !ctParty(c, i.user.id) && i.user.id !== c.mm && !appStaff(i.member)) return reply(i, no(t("Réservé aux personnes du cross-trade, au middleman et au staff.", "Only for the people of the cross-trade, the middleman and staff.")));
    if (!on && !appStaff(i.member)) return reply(i, no(t("Seul le staff peut dégeler.", "Only staff can unfreeze.")));
    if (c.frozen === on) return reply(i, no(t("Déjà dans cet état.", "Already in that state.")));
    c.frozen = on;
    save(true);
    await i.update(ctBody(c));
    const staff = db.cfg.apps.staffRoleId;
    await i.channel.send({ content: on ? t(`🚨 <@${i.user.id}> appelle le staff : le cross-trade est **gelé**. ${staff ? `<@&${staff}>` : "Staff"}, merci de regarder.`, `🚨 <@${i.user.id}> calls staff: the cross-trade is **frozen**. ${staff ? `<@&${staff}>` : "Staff"}, please look.`) : t("🧊 Le staff a dégelé le cross-trade.", "🧊 Staff unfroze the cross-trade."), allowedMentions: { roles: on && staff ? [staff] : [] } }).catch(() => {});
    await log(i.guild, `${on ? "🚨" : "🧊"} **Cross-trade #${c.n}**  ·  ${on ? t("gelé par", "frozen by") : t("dégelé par", "unfrozen by")} <@${i.user.id}>`, 0x3498db, "ticket");
  }
  async function ctClose(i) {
    const c = ctTicketOf(i.channel);
    if (!ctNeed(i, c)) return;
    if (!ctParty(c, i.user.id) && i.user.id !== c.mm && !appStaff(i.member)) return reply(i, no(t("Réservé aux personnes du cross-trade, au middleman et au staff.", "Only for the people of the cross-trade, the middleman and staff.")));
    if ((c.recvA || c.recvB) && !ctFinal(c)) return reply(i, no(t("Des objets sont chez le middleman : termine ou annule le cross-trade avant de fermer.", "Items are with the middleman: finish or cancel the cross-trade before closing.")));
    await i.deferUpdate().catch(() => {});
    delete db.crosstrades[i.channel.id];
    save(true);
    await log(i.guild, `🔒 **Cross-trade #${c.n}**  ·  ${t("ticket fermé par", "ticket closed by")} <@${i.user.id}>`, 0x747f8d, "ticket");
    await saveTranscript(i.channel, i.user).catch(() => false);
    delete db.idle[i.channel.id];
    await i.channel.delete("cross-trade closed").catch((error) => console.error("⚠️ Could not delete the ticket:", error?.message || error));
  }

  /* ---------- wiring ---------- */
  async function handleInteraction(i) {
    if (!ON) return false;
    try {
      if (i.isChatInputCommand?.() && !MM_ON && MM_ONLY.has(i.commandName)) return (await reply(i, no(t("Cette commande n'existe plus sur ce serveur.", "This command no longer exists on this server."))), true);
      if (i.isChatInputCommand?.() && NAMES.has(i.commandName)) {
        if (!i.guild) return (await reply(i, no(t("Utilise cette commande sur le serveur.", "Use this command in the server."))), true);
        await H[i.commandName](i);
        return true;
      }
      if (i.isAutocomplete?.() && i.commandName === "ticket") return (await tkAutocomplete(i), true);
      if (i.isAutocomplete?.() && i.commandName === "backup") return (await backupAutocomplete(i), true);
      if (i.customId === "cs:enter") return (await casinoEnter(i), true);
      if (typeof i.customId === "string" && i.customId.startsWith("cg:")) {
        const [, game, action, id] = i.customId.split(":");
        await csButton(i, game, action, id);
        return true;
      }
      if (typeof i.customId === "string" && i.customId.startsWith("pf:")) {
        const [, kind, a, b] = i.customId.split(":");
        await pfButton(i, kind, a, b);
        return true;
      }
      if (i.isAutocomplete?.() && i.commandName === "recrutement") return (await rcAutocomplete(i), true);
      if (typeof i.customId === "string" && i.customId.startsWith("rc:")) {
        const [, kind, arg] = i.customId.split(":");
        await rcButton(i, kind, arg);
        return true;
      }
      if (typeof i.customId === "string" && i.customId.startsWith("bk:")) {
        await backupButton(i, i.customId.slice(3));
        return true;
      }
      if (typeof i.customId === "string" && i.customId.startsWith("mu:")) {
        await musicButton(i, i.customId.slice(3));
        return true;
      }
      if (typeof i.customId === "string" && i.customId.startsWith("tk:")) {
        const [, kind, arg] = i.customId.split(":");
        await tkButton(i, kind, arg);
        return true;
      }
      if (typeof i.customId === "string" && i.customId.startsWith("em:")) {
        const [, kind, id] = i.customId.split(":");
        await emojiButton(i, kind, id);
        return true;
      }
      if (typeof i.customId === "string" && i.customId.startsWith("ix:")) {
        if (i.isStringSelectMenu?.() && i.customId === "ix:pick") await ixOpen(i);
        else if (i.isButton?.() && i.customId.startsWith("ix:open:")) await ixOpen(i, i.customId.slice(8));
        else if (i.isButton?.() && i.customId === "ix:done") await ixDone(i);
        else if (i.isButton?.() && i.customId === "ix:close") await ixClose(i);
        return true;
      }
      if (typeof i.customId === "string" && i.customId.startsWith("ct:")) {
        const [, kind, arg] = i.customId.split(":");
        if (i.isButton?.()) {
          if (kind === "open") await ctOpen(i);
          else if (kind === "add") await ctAdd(i);
          else if (kind === "offer") await ctOffer(i);
          else if (kind === "confirm") await ctConfirm(i);
          else if (kind === "claim") await ctClaim(i);
          else if (kind === "release") await ctRelease(i);
          else if (["recvA", "recvB", "delA", "delB"].includes(kind)) await ctTick(i, kind);
          else if (kind === "cancel") await ctCancel(i);
          else if (kind === "freeze") await ctFreeze(i, true);
          else if (kind === "unfreeze") await ctFreeze(i, false);
          else if (kind === "close") await ctClose(i);
        } else if (i.isModalSubmit?.() && kind === "m" && arg === "offer") await ctOfferSubmit(i);
        else if (i.isUserSelectMenu?.() && kind === "pick") await ctPick(i);
        else if (i.isStringSelectMenu?.() && kind === "cat") await ctOpen(i, i.values?.[0] || "");
        return true;
      }
      if (typeof i.customId === "string" && i.customId.startsWith("ap:")) {
        const [, kind, arg] = i.customId.split(":");
        if (i.isButton?.()) {
          if (kind === "open") await appOpen(i, arg);
          else if (kind === "myxp") await appMyXp(i);
          else if (kind === "acc") await appAccept(i);
          else if (kind === "dec") await appDecline(i);
          else if (kind === "close") await appClose(i);
        } else if (i.isModalSubmit?.() && kind === "m") {
          if (arg === "dec") await appDeclined(i);
          else await appSubmit(i, arg);
        }
        return true;
      }
      if (i.isModalSubmit?.() && typeof i.customId === "string" && i.customId.startsWith("tl:vrm:")) {
        await roomModal(i, i.customId.split(":")[2]);
        return true;
      }
      if (i.isModalSubmit?.() && i.customId === "tl:rulesm") {
        await rulesModalSubmit(i);
        return true;
      }
      if (i.isButton?.() && typeof i.customId === "string" && i.customId.startsWith("tl:")) {
        const [, kind, arg] = i.customId.split(":");
        if (kind === "rr") await roleButton(i, arg);
        else if (kind === "pgoff") await pingsOff(i);
        else if (kind === "salons") await salonsButton(i, arg);
        else if (kind === "poll") await pollVote(i, Number(arg));
        else if (kind === "gw") await giveawayJoin(i);
        else if (kind === "gwlist") await giveawayList(i);
        else if (kind === "vr") await roomButton(i, arg);
        else if (kind === "rules") await rulesAccept(i);
        else if (kind === "keep") await keepTicket(i);
        else if (kind === "ttt") await tttPlay(i, arg, i.customId.split(":")[3]);
        else if (kind === "c4") await c4Play(i, arg, i.customId.split(":")[3]);
        else if (kind === "setup") await (arg === "vyes" || arg === "vno" ? setupVocDeleteButton(i, arg === "vyes" ? "yes" : "no") : setupDeleteButton(i, arg));
        return true;
      }
    } catch (error) {
      const what = i.commandName ? `/${i.commandName}` : i.customId ? `"${String(i.customId).split(":").slice(0, 2).join(":")}"` : "?";
      const age = i.createdTimestamp ? ` ${((Date.now() - i.createdTimestamp) / 1000).toFixed(1)} s after the click` : "";
      console.error(`⚠️ Tools error (${what},${age}):`, error?.message || error);
      const message = { content: no(t("Une erreur est survenue.", "Something went wrong.")), flags: ephemeral };
      if (i.deferred || i.replied) await i.followUp(message).catch(() => {});
      else await i.reply(message).catch(() => {});
      return true;
    }
    return false;
  }

  let tickTimer = null;
  let panelTimer = null;
  let exitHooked = false;
  /* ---------- prefix commands: ".ban @someone reason" runs the same thing as /ban ---------- */
  const PREFIX_SKIP = new Set(["dashboard"]); // its login link must stay private
  const PREFIX_ALIASES = { mute: "timeout", tempmute: "timeout", unmute: "untimeout", lb: "leaderboard", top: "leaderboard", purge: "clear", h: "help", aide: "help", niveau: "rank", lvl: "rank", av: "avatar", si: "serverinfo", ui: "userinfo", ping: "ping" };
  let prefixSchemas = null;
  const prefixSchema = (name) => (prefixSchemas ||= new Map(commands().map((c) => [c.name, c]))).get(name);
  const OPT = { SUB: 1, GROUP: 2, STRING: 3, INTEGER: 4, BOOLEAN: 5, USER: 6, CHANNEL: 7, ROLE: 8, MENTIONABLE: 9, NUMBER: 10, ATTACHMENT: 11 };
  const idIn = (s) => (String(s).match(/^<[@#][!&]?(\d{15,25})>$/) || String(s).match(/^(\d{15,25})$/) || [])[1] || "";
  function prefixUsage(pre, name, sub, options) {
    const parts = (options || []).filter((o) => o.type > 2).map((o) => (o.required ? `<${o.name}>` : `[${o.name}]`));
    return `\`${pre}${name}${sub ? ` ${sub}` : ""}${parts.length ? ` ${parts.join(" ")}` : ""}\``;
  }
  /* one value read from the words of the message (null = this word is not for this option) */
  async function prefixValue(o, word, message) {
    const g = message.guild;
    if (o.type === OPT.STRING) {
      if (o.name === "duree" && !/^\d+\s*[a-z]*$/i.test(word)) return null; // "10m", "2h"
      if (o.choices?.length) return o.choices.find((c) => String(c.value).toLowerCase() === word.toLowerCase() || String(c.name).toLowerCase() === word.toLowerCase())?.value ?? null;
      return word;
    }
    if (o.type === OPT.INTEGER || o.type === OPT.NUMBER) {
      const n = o.type === OPT.INTEGER ? (/^-?\d+$/.test(word) ? parseInt(word, 10) : NaN) : Number(word.replace(",", "."));
      if (!Number.isFinite(n)) return null;
      if (o.choices?.length && !o.choices.some((c) => c.value === n)) return null;
      return n;
    }
    if (o.type === OPT.BOOLEAN) return /^(oui|yes|true|on|1|vrai)$/i.test(word) ? true : /^(non|no|false|off|0|faux)$/i.test(word) ? false : null;
    if (o.type === OPT.USER || o.type === OPT.MENTIONABLE) {
      const id = idIn(word);
      if (!id || word.startsWith("<#") || word.startsWith("<@&")) return null;
      const user = await Promise.resolve(client.users.fetch(id)).catch(() => null);
      return user ? { user, member: await Promise.resolve(g.members.fetch(id)).catch(() => null) } : null;
    }
    if (o.type === OPT.ROLE) {
      const id = idIn(word);
      return (id && g.roles.cache.get(id)) || [...g.roles.cache.values()].find((r) => r.name.toLowerCase() === word.toLowerCase().replace(/^@/, "")) || null;
    }
    if (o.type === OPT.CHANNEL) {
      const id = idIn(word);
      const ch = (id && g.channels.cache.get(id)) || [...g.channels.cache.values()].find((c) => c.name.toLowerCase() === word.toLowerCase().replace(/^#/, ""));
      if (!ch || (o.channel_types?.length && !o.channel_types.includes(ch.type))) return null;
      return ch;
    }
    return null;
  }
  async function onPrefix(message) {
    const pre = db.cfg.prefix.char;
    if (!pre || !message.guild || message.author?.bot || !message.member) return false;
    const content = String(message.content || "");
    if (!content.startsWith(pre)) return false;
    const body = content.slice(pre.length);
    const head = body.match(/^([\p{L}\d_-]+)/u);
    if (!head) return false;
    let name = head[1].toLowerCase();
    name = PREFIX_ALIASES[name] || name;
    if (!NAMES.has(name) || PREFIX_SKIP.has(name) || (!MM_ON && MM_ONLY.has(name))) return false;
    const schema = prefixSchema(name);
    if (!schema) return false;
    const say = (text) => message.reply({ content: text, allowedMentions: { repliedUser: false, parse: [] } }).then((m) => setTimeout(() => m.delete().catch(() => {}), 10_000).unref?.()).catch(() => {});
    // the same permission as the / command
    if (schema.default_member_permissions != null) {
      const need = BigInt(schema.default_member_permissions);
      const have = BigInt(message.member.permissions?.bitfield ?? 0);
      if ((have & 8n) !== 8n && (have & need) !== need) return say(no(t("Tu n'as pas la permission d'utiliser cette commande.", "You are not allowed to use this command."))), true;
    }
    // the words (quotes keep a sentence together)
    const words = [];
    const re = /"([^"]*)"|«\s*([^»]*?)\s*»|(\S+)/g;
    const rest = body.slice(head[0].length);
    for (let m; (m = re.exec(rest)); ) words.push({ v: m[1] ?? m[2] ?? m[3], at: m.index });
    let options = schema.options || [];
    let group = null, sub = null;
    if (options.some((o) => o.type === OPT.GROUP)) {
      const gName = words[0]?.v?.toLowerCase();
      const gr = options.find((o) => o.type === OPT.GROUP && o.name === gName);
      if (gr) {
        group = gr.name;
        words.shift();
        options = gr.options || [];
      }
    }
    if (options.some((o) => o.type === OPT.SUB)) {
      const subs = options.filter((o) => o.type === OPT.SUB);
      const sName = words[0]?.v?.toLowerCase();
      const sb = subs.find((o) => o.name === sName);
      if (!sb) return say(t(`ℹ️ **${pre}${name}** : ${subs.map((x) => `\`${pre}${name} ${x.name}\``).join(" · ")}`, `ℹ️ ${subs.map((x) => `${pre}${name} ${x.name}`).join(" · ")}`)), true;
      sub = sb.name;
      words.shift();
      options = sb.options || [];
    }
    const vals = {};
    // name:value anywhere
    for (let k = words.length - 1; k >= 0; k--) {
      const kv = words[k].v.match(/^([\w-]+):(.+)$/s);
      const o = kv && options.find((x) => x.name === kv[1].toLowerCase());
      if (!o) continue;
      const v = await prefixValue(o, kv[2], message);
      if (v !== null) {
        vals[o.name] = v;
        words.splice(k, 1);
      }
    }
    // then the words in order
    const todo = options.filter((o) => !(o.name in vals) && o.type !== OPT.ATTACHMENT);
    for (const [k, o] of todo.entries()) {
      if (!words.length) break;
      const laterText = todo.slice(k + 1).some((x) => x.type === OPT.STRING && !x.choices?.length);
      if (o.type === OPT.STRING && !o.choices?.length && o.name !== "duree" && !laterText) {
        vals[o.name] = rest.slice(words[0].at).trim().replace(/^"(.*)"$/s, "$1"); // a text at the end takes the rest of the message
        words.length = 0;
        break;
      }
      const v = await prefixValue(o, words[0].v, message);
      if (v === null) {
        if (o.required) return say(no(t(`\`${words[0].v}\` ne va pas pour **${o.name}**. Utilisation : ${prefixUsage(pre, name, sub, options)}`, `Usage: ${prefixUsage(pre, name, sub, options)}`))), true;
        continue; // an optional one that is not there
      }
      vals[o.name] = v;
      words.shift();
    }
    const files = [...(message.attachments?.values?.() || [])];
    for (const o of options.filter((x) => x.type === OPT.ATTACHMENT)) if (!(o.name in vals) && files.length) vals[o.name] = files.shift();
    const missing = options.filter((o) => o.required && !(o.name in vals));
    if (missing.length) return say(t(`ℹ️ Utilisation : ${prefixUsage(pre, name, sub, options)}`, `ℹ️ Usage: ${prefixUsage(pre, name, sub, options)}`)), true;
    await prefixRun(message, name, group, sub, vals);
    return true;
  }
  /* a pretend interaction: the / command code runs as it is, the answers go in the channel */
  async function prefixRun(message, name, group, sub, vals) {
    let sent = null, hidden = false;
    const clean = (body) => {
      const b = typeof body === "string" ? { content: body } : { ...(body || {}) };
      const eph = Boolean((Number(b.flags) || 0) & Number(ephemeral)) || b.ephemeral === true;
      delete b.flags;
      delete b.ephemeral;
      delete b.fetchReply;
      delete b.withResponse;
      b.allowedMentions = { repliedUser: false, ...(b.allowedMentions || { parse: [] }) };
      return [b, eph];
    };
    // a private answer is shown for a few seconds, then removed with the command
    const vanish = () => {
      if (!hidden || !sent) return;
      setTimeout(() => {
        sent?.delete?.().catch(() => {});
        message.delete?.().catch(() => {});
      }, 12_000).unref?.();
    };
    const out = async (body) => {
      const [b, eph] = clean(body);
      if (eph && b.files?.length) {
        // a private file (like a backup) goes in private messages
        const dm = await message.author.send(b).catch(() => null);
        if (dm) return dm;
      }
      hidden = hidden || eph;
      sent = sent ? await sent.edit(b).catch(() => sent) : await message.reply(b).catch(() => message.channel.send(b).catch(() => null));
      vanish();
      return sent;
    };
    const get = (k) => (k in vals ? vals[k] : null);
    const ix = {
      id: message.id,
      prefixed: true,
      commandName: name,
      guild: message.guild,
      guildId: message.guild.id,
      channel: message.channel,
      channelId: message.channelId,
      user: message.author,
      member: message.member,
      memberPermissions: message.member.permissions,
      client: message.client || client,
      createdTimestamp: Date.now(),
      locale: "fr",
      deferred: false,
      replied: false,
      isChatInputCommand: () => true,
      isCommand: () => true,
      isRepliable: () => true,
      inGuild: () => true,
      isAutocomplete: () => false,
      isButton: () => false,
      isStringSelectMenu: () => false,
      isUserSelectMenu: () => false,
      isRoleSelectMenu: () => false,
      isChannelSelectMenu: () => false,
      isModalSubmit: () => false,
      options: {
        getSubcommand: () => sub,
        getSubcommandGroup: () => group,
        getString: get,
        getInteger: get,
        getNumber: get,
        getBoolean: get,
        getUser: (k) => get(k)?.user ?? null,
        getMember: (k) => get(k)?.member ?? null,
        getRole: get,
        getChannel: get,
        getMentionable: (k) => get(k)?.member ?? get(k)?.user ?? null,
        getAttachment: (k) => {
          const a = get(k);
          return a ? { url: a.url, name: a.name, contentType: a.contentType, size: a.size } : null;
        },
        getFocused: () => "",
        get: (k) => (k in vals ? { name: k, value: vals[k] } : null),
      },
      reply: async (b) => {
        ix.replied = true;
        return out(b);
      },
      deferReply: async (o) => {
        ix.deferred = true;
        hidden = hidden || Boolean((Number(o?.flags) || 0) & Number(ephemeral)) || o?.ephemeral === true;
        message.channel.sendTyping?.().catch(() => {});
      },
      editReply: async (b) => out(b),
      followUp: async (b) => {
        const [x] = clean(b);
        return message.channel.send(x).catch(() => null);
      },
      fetchReply: async () => sent,
      deleteReply: async () => sent?.delete?.().catch(() => {}),
      showModal: async () => out({ content: no(t(`Cette commande ouvre une fenêtre : utilise-la avec **/${name}**.`, `This command opens a window: use **/${name}**.`)), flags: ephemeral }),
      update: async (b) => out(b),
      deferUpdate: async () => {},
    };
    await handleInteraction(ix);
  }

  function attach(discordClient, canReadMessages) {
    client = discordClient;
    canRead = Boolean(canReadMessages);
    if (!ON) return;
    load();
    loadBackdrops();
    gfx.setTheme(db.cfg.theme);
    startDashboard();
    client.on(Events.MessageCreate, async (message) => {
      try {
        if (message.member && db.cfg.supporter.tagRole) syncTag(message.member).catch(() => {});
        if (await onPrefix(message)) return;
        if (await onCommandsOnly(message)) return;
        if (await onCounting(message)) return;
        if (await protect(message)) return;
        if (await onVouchChannelMessage(message)) return;
        translateTicket(message).catch((e) => console.error("⚠️ Translation:", e?.message || e)); // does not wait: xp and quiz go on
        if (await onQuizAnswer(message)) return;
        await onXp(message);
      } catch (error) {
        console.error("⚠️ Tools message error:", error?.message || error);
      }
    });
    client.on(Events.MessageDelete, (m) => {
      if (m.author?.bot || !m.guild) return;
      log(m.guild, `🗑️ ${t("Message supprimé", "Message deleted")} ${m.author ? `${m.author}` : ""} <#${m.channelId}>\n${m.content ? String(m.content).slice(0, 1500) : t("(contenu inconnu)", "(unknown content)")}`);
    });
    client.on(Events.MessageUpdate, (a, b) => {
      if (a.author?.bot || !a.guild || !a.content || a.content === b.content) return;
      log(a.guild, `✏️ ${t("Message modifié", "Message edited")} ${a.author} <#${a.channelId}>\n**${t("Avant", "Before")}:** ${String(a.content).slice(0, 700)}\n**${t("Après", "After")}:** ${String(b.content || "").slice(0, 700)}`);
    });
    client.on(Events.GuildMemberAdd, (m) => onJoin(m).catch((e) => console.error("⚠️ Tools join error:", e?.message || e)));
    client.on(Events.GuildMemberRemove, (m) => onLeave(m).catch(() => {}));
    client.on(Events.GuildMemberAdd, (m) => scamOnJoin(m).catch(() => {}));
    client.on(Events.GuildMemberAdd, (m) => trackJoin(m).catch(() => {}));
    client.on(Events.GuildMemberUpdate, (_, m) => syncTag(m).catch(() => {}));
    client.on(Events.PresenceUpdate, async (_, p) => {
      await syncStatus(p).catch(() => {});
      if (p?.member) await syncTag(p.member).catch(() => {}); // profile changes (like the server tag) come with presence updates too
    });
    client.on(Events.GuildMemberRemove, (m) => trackLeave(m).catch(() => {}));
    client.on(Events.InviteCreate, (inv) => inv.guild && cacheInvites(inv.guild).catch(() => {}));
    client.on(Events.InviteDelete, (inv) => inv.guild && cacheInvites(inv.guild).catch(() => {}));
    client.on(Events.ChannelCreate, (c) => scamCheckChannel(c).catch(() => {}));
    client.on(Events.ChannelUpdate, (_, c) => scamCheckChannel(c).catch(() => {}));
    client.on(Events.VoiceStateUpdate, (a, b) => onVoice(a, b).catch((e) => console.error("⚠️ Tools voice error:", e?.message || e)));
    client.on(Events.GuildBanAdd, (b) => log(b.guild, `🔨 **Ban** ${b.user.username} (${b.user.id})`, 0xed4245));
    if (tickTimer) clearInterval(tickTimer);
    tickTimer = setInterval(() => {
      tickGiveaways().catch(() => {});
      tickLocks().catch((e) => console.error("⚠️ locks:", e?.message || e));
      tickVoc().catch((e) => console.error("⚠️ voc:", e?.message || e));
      tickVoiceXp().catch((e) => console.error("⚠️ voice xp:", e?.message || e));
      tickAutoQuiz().catch((e) => console.error("⚠️ auto quiz:", e?.message || e));
      tickIdleTickets().catch((e) => console.error("⚠️ idle tickets:", e?.message || e));
      refreshXpBoard().catch((e) => console.error("⚠️ xp board:", e?.message || e));
      tickCounters().catch((e) => console.error("⚠️ counters:", e?.message || e));
      scanSupporters().catch((e) => console.error("⚠️ supporters:", e?.message || e));
      backupAutoTick().catch((e) => console.error("⚠️ backup:", e?.message || e));
      // the invites of each server are read once the bot is connected (needed to know who invited a newcomer)
      for (const g of client.guilds?.cache?.values?.() || []) if (!inviteUses.has(g.id)) cacheInvites(g).catch(() => {});
    }, 30_000);
    tickTimer.unref?.();
    // the vouch ranking is checked every second and redrawn quietly when it changed
    if (panelTimer) clearInterval(panelTimer);
    panelTimer = setInterval(() => refreshVouchPanel().catch((e) => console.error("⚠️ Vouch panel:", e?.message || e)), 1000);
    panelTimer.unref?.();
    if (!exitHooked) {
      exitHooked = true;
      process.on("exit", () => save(true));
    }
    if (!canReadMessages) console.log("ℹ️ Multitools: levels, anti-spam, anti-links and welcome need the Message Content and Server Members intents (see the setup note).");
    else console.log("🧰 Multitools enabled (levels, moderation, welcome, roles, fun, logs, security).");
  }

  return { ON, commands, handleInteraction, attach, transcript: saveTranscript, logChannelId: () => (ON ? db.cfg.logs.channelId : ""), _test: { onPrefix, saveBackdrop, removeBackdrop, backdropPreview, hasBackdrop, BG_KINDS, welcomeCard, saveCardBackground, fetchPng, wipeRoles, saveBackup, snapshotGuild, restoreGuild, wipeChannels, refreshPingPanels, PINGS, pingPanelBody, makePingRoles, dashRequest, dashTokens, cleanSection, dashState, thankSupporter, thanked, scanSupporters, syncTag, syncStatus, wearsTag, emojiPending, renderEmoji, addCoins, coinsOf, duels, onCounting, tickCounters, cacheInvites, trackJoin, trackLeave, onCommandsOnly, badWordIn, refreshXpBoard, saveTranscript, transcriptHtml, scamCheckChannel, scamOnJoin, tickIdleTickets, closeTicketChannel, translateReset: () => (translatorDown.clear(), (translatorFirst = 0)), TRANSLATORS: () => TRANSLATORS, translateTicket, vouchStats, vouchRanking, refreshVouchPanel, onVouchChannelMessage, postSticky, roomPanel, onLeave, ctPhase, tickVoiceXp, claimGate, loadAvatar, onVoice, tickVoc, tickLocks, createLevelRoles, giveRewards, tickAutoQuiz, quizzes, expireQuiz, onQuizAnswer, addXp, norm, makeQuiz, gfx, save, load, levelOf, need, onXp, protect, parseDuration, getDb: () => db, H, fill, draw, endGiveaway, tickGiveaways, onJoin, roleButton, pollVote, giveawayJoin } };
})();

/* =====================================================
   PART 2: DISCORD BOT (panel + tickets)
===================================================== */

const {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  MessageFlags,
  PermissionFlagsBits,
  REST,
  Routes,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
} = require("discord.js");

if (process.argv[2] === "new-seed") {
  middleman.newSeed(process.argv.includes("--save"), process.argv.includes("--force"));
  process.exit(0);
}

// the middleman (Litecoin / PayPal tickets) is off unless MIDDLEMAN=on; only then MM_SEED is needed
const MIDDLEMAN_ON = /^(on|yes|true|1)$/i.test(String(process.env.MIDDLEMAN || "off").trim());
const missing = ["DISCORD_TOKEN", "CLIENT_ID", "GUILD_ID", ...(MIDDLEMAN_ON ? ["MM_SEED"] : [])].filter((key) => !process.env[key]);
if (missing.length) {
  console.error(`❌ Missing in .env: ${missing.join(", ")} (see .env.example)`);
  process.exit(1);
}

const STAFF_ROLE_ID = process.env.MM_STAFF_ROLE_ID || "";
const CATEGORY_ID = process.env.MM_CATEGORY_ID || "";
const LOG_CHANNEL_ID = process.env.MM_LOG_CHANNEL_ID || "";
const ephemeral = MessageFlags.Ephemeral;

const FULL_INTENTS = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildModeration, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildInvites];
const BASIC_INTENTS = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.GuildModeration, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildInvites];
const PRESENCE_INTENTS = [...FULL_INTENTS, GatewayIntentBits.GuildPresences]; // Presence: for the /azari status role
let client = new Client({ intents: tools.ON ? PRESENCE_INTENTS : [GatewayIntentBits.Guilds] });

const isStaff = (member) =>
  Boolean(
    member?.permissions?.has(PermissionFlagsBits.Administrator) ||
      (STAFF_ROLE_ID && member?.roles?.cache?.has(STAFF_ROLE_ID))
  );

/* ---------- panels: one for Litecoin, one for PayPal ---------- */

const PANEL_FR = String(process.env.TOOLS_LANG || "fr").trim().toLowerCase() !== "en";
const pt = (fr, en) => (PANEL_FR ? fr : en);
const PANELS_FILE = require("path").join(process.env.DATA_DIR || __dirname, "panels.json");
const panelRegistry = (() => {
  let list = [];
  try {
    list = JSON.parse(require("fs").readFileSync(PANELS_FILE, "utf8"));
    if (!Array.isArray(list)) list = [];
  } catch {
    /* no panel yet */
  }
  return {
    all: () => list,
    add: (entry) => {
      list.push(entry);
      panelRegistry.save();
    },
    drop: (messageId) => {
      list = list.filter((p) => p.messageId !== messageId);
      panelRegistry.save();
    },
    save: () => {
      try {
        require("fs").writeFileSync(PANELS_FILE, JSON.stringify(list));
      } catch (error) {
        console.error("⚠️ Could not save panels.json:", error?.message || error);
      }
    },
  };
})();

const PANEL_LOOK = {
  ltc: { color: 0x5865f2, banner: ["#2b3a8f", "#7b4dd6"], subtitle: "LITECOIN MIDDLEMAN", title: "💱  AZARI  ·  Litecoin Middleman", button: "Open a Litecoin ticket", buttonFr: "Ouvrir un ticket Litecoin", emoji: "💱", style: ButtonStyle.Primary },
  paypal: { color: 0x0070ba, banner: ["#0a3d91", "#1a8cff"], subtitle: "PAYPAL MIDDLEMAN", title: "💙  AZARI  ·  PayPal Middleman", button: "Open a PayPal ticket", buttonFr: "Ouvrir un ticket PayPal", emoji: "💙", style: ButtonStyle.Success },
};

/* The panel as it is posted and refreshed: banner, steps, live numbers and the buttons. */
function buildPanel(type) {
  const look = PANEL_LOOK[type];
  const stats = middleman.panelStats(type);
  const file = new AttachmentBuilder(gfx.banner("AZARI", look.subtitle, look.banner[0], look.banner[1], type), { name: `azari-${type}.png` });
  const steps =
    type === "paypal"
      ? pt("**①** Ticket  **②** Accord  **③** PayPal du staff  **④** Vérification  **⑤** Livraison  **⑥** Versement", "**①** Ticket  **②** Agree  **③** Staff PayPal  **④** Check  **⑤** Delivery  **⑥** Payout")
      : pt("**①** Ticket  **②** Accord  **③** Dépôt  **④** Livraison  **⑤** Libération", "**①** Ticket  **②** Agree  **③** Deposit  **④** Delivery  **⑤** Release");
  const intro =
    type === "paypal"
      ? pt("Le **staff vérifie le paiement** et ne paie le vendeur qu'une fois le deal terminé.", "**Staff checks the payment** and only pays the seller once the deal is done.")
      : pt("Le bot **garde les LTC** jusqu'à ce que les deux soient satisfaits.", "The bot **holds the LTC** until both sides are happy.");
  const numbers = pt(
    `📊  ✅ **${stats.done}** terminés  ·  ⏳ **${stats.active}** en cours  ·  💰 **${stats.volume}**  ·  🟢 en ligne`,
    `📊  ✅ **${stats.done}** completed  ·  ⏳ **${stats.active}** in progress  ·  💰 **${stats.volume}**  ·  🟢 online`
  );
  const main = new EmbedBuilder()
    .setColor(look.color)
    .setTitle(look.title)
    .setDescription(`${intro}\n${steps}\n${numbers}`)
    .setImage(`attachment://azari-${type}.png`)
    .setFooter({ text: type === "paypal" ? pt("Écris toujours la référence dans la note PayPal  ·  🇫🇷 / 🇬🇧", "Always write the reference in the PayPal note  ·  🇫🇷 / 🇬🇧") : pt("Montants en LTC, $ ou €  ·  petits frais réseau  ·  🇫🇷 / 🇬🇧", "Amounts in LTC, $ or €  ·  small network fee  ·  🇫🇷 / 🇬🇧") })
    .setTimestamp();

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`open_ticket:${type}`).setLabel(pt(look.buttonFr, look.button)).setEmoji(look.emoji).setStyle(look.style),
    new ButtonBuilder().setCustomId(`panel:how:${type}`).setLabel(pt("Comment ça marche", "How it works")).setEmoji("❓").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`panel:fees:${type}`).setLabel(pt("Frais et limites", "Fees and limits")).setEmoji("💰").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`panel:mine:${type}`).setLabel(pt("Mon ticket", "My ticket")).setEmoji("🎫").setStyle(ButtonStyle.Secondary)
  );
  // Litecoin only: short and red. The system is automatic: nobody may ask for a payment to their own address
  const alert = new EmbedBuilder()
    .setColor(0xed4245)
    .setTitle(pt("🚨  Système 100 % automatique", "🚨  100% automatic system"))
    .setDescription(
      pt(
        "Personne ne reçoit ton paiement : le bot s'en charge. Si un **staff** ou un **middleman** te demande de payer **son adresse** : **ne le fais pas** et **signale-le** à un administrateur (arnaque).",
        "Nobody receives your payment: the bot handles it. If a **staff** member or **middleman** asks you to pay **their address**: **do not do it** and **report it** to an administrator (scam)."
      )
    );
  return { embeds: type === "ltc" ? [main, alert] : [main], components: [row], files: [file] };
}

async function postPanel(interaction) {
  if (!interaction.memberPermissions.has(PermissionFlagsBits.Administrator)) {
    return interaction.reply({ content: "❌ Only administrators can use this command.", flags: ephemeral });
  }
  const type = interaction.options?.getString("type") === "paypal" ? "paypal" : "ltc";
  if (type === "paypal" && !middleman.paypalStatus().configured) {
    return interaction.reply({ content: "❌ PayPal is not available.", flags: ephemeral });
  }
  const message = await interaction.channel.send(buildPanel(type));
  if (message?.id) panelRegistry.add({ channelId: interaction.channelId, messageId: message.id, type });
  return interaction.reply({ content: `✅ ${type === "paypal" ? "PayPal" : "Litecoin"} panel posted. ${pt("Les chiffres se mettent à jour tout seuls.", "The numbers update by themselves.")}`, flags: ephemeral });
}

/* Every few minutes the posted panels get fresh numbers (a panel that was deleted is forgotten). */
async function refreshPanels() {
  for (const entry of [...panelRegistry.all()]) {
    const channel = await client.channels.fetch(entry.channelId).catch(() => null);
    const message = channel?.messages ? await channel.messages.fetch(entry.messageId).catch(() => null) : null;
    if (!message) {
      panelRegistry.drop(entry.messageId);
      continue;
    }
    const fresh = buildPanel(entry.type);
    await message.edit({ embeds: fresh.embeds, components: fresh.components }).catch((error) => console.error("⚠️ Panel refresh failed:", error?.message || error));
  }
}

/* The info buttons of a panel answer in the language of the person who clicks. */
async function panelButton(interaction) {
  const [, action, rawType] = String(interaction.customId).split(":"); // panel:<how|fees|mine>:<ltc|paypal>
  const type = rawType === "paypal" ? "paypal" : "ltc";
  const fr = userIsFrench(interaction);
  const T = (en, frText) => (fr ? frText : en);
  const info = middleman.panelInfo();
  const look = PANEL_LOOK[type];
  if (action === "mine") {
    const existing = findOpenTicket(interaction.guild, interaction.user.id, type);
    return interaction.reply({ content: existing ? T(`🎫 Your open ticket: ${existing}`, `🎫 Ton ticket ouvert : ${existing}`) : T("🎫 You have no open ticket. Press the first button to open one.", "🎫 Tu n'as pas de ticket ouvert. Appuie sur le premier bouton pour en ouvrir un."), flags: ephemeral });
  }
  if (action === "fees") {
    const lines =
      type === "paypal"
        ? [
            T(`• Minimum deal: **${info.paypalMin}**`, `• Deal minimum : **${info.paypalMin}**`),
            T("• Currency: **dollars or euros**, you choose in the ticket", "• Devise : **dollars ou euros**, tu choisis dans le ticket"),
            T("• Every payment is **checked by staff** on PayPal before the deal goes on", "• Chaque paiement est **vérifié par le staff** sur PayPal avant la suite du deal"),
            ...(info.paypalNote ? [`• ℹ️ ${info.paypalNote}`] : []),
          ]
        : [
            T(`• Minimum deal: **${info.minLtc} LTC**`, `• Deal minimum : **${info.minLtc} LTC**`),
            T(`• Payment is secured after **${info.confirmations} confirmations**`, `• Le paiement est sécurisé après **${info.confirmations} confirmations**`),
            T("• Only a small **network fee** is taken from the amount sent, nothing else", "• Seuls de petits **frais réseau** sont déduits du montant envoyé, rien d'autre"),
            T("• Type the amount in **LTC, $ or €**", "• Écris le montant en **LTC, $ ou €**"),
          ];
    return interaction.reply({ embeds: [new EmbedBuilder().setColor(look.color).setTitle(T("💰  Fees and limits", "💰  Frais et limites")).setDescription(lines.join("\n"))], flags: ephemeral });
  }
  const how =
    type === "paypal"
      ? [
          T("**1.** Open a ticket and add the person you trade with.", "**1.** Ouvre un ticket et ajoute la personne avec qui tu échanges."),
          T("**2.** Choose who pays and who gets paid, then the amount ($ or €).", "**2.** Choisissez qui paie et qui est payé, puis le montant ($ ou €)."),
          T("**3.** A staff member gives their PayPal, the payer sends the money with the **reference**.", "**3.** Un staff donne son PayPal, le payeur envoie l'argent avec la **référence**."),
          T("**4.** Staff checks the payment. The seller then delivers.", "**4.** Le staff vérifie le paiement. Le vendeur livre ensuite."),
          T("**5.** The payer releases, staff pays the seller. 🎉", "**5.** Le payeur libère, le staff paie le vendeur. 🎉"),
          T("🛟 A problem at any step? **Call staff**: the deal is frozen until staff decides.", "🛟 Un problème ? **Appeler le staff** : le deal est gelé jusqu'à la décision du staff."),
        ]
      : [
          T("**1.** Open a ticket and add the person you trade with.", "**1.** Ouvre un ticket et ajoute la personne avec qui tu échanges."),
          T("**2.** Choose who sends and who receives the LTC, then the amount.", "**2.** Choisissez qui envoie et qui reçoit les LTC, puis le montant."),
          T("**3.** The sender pays the deposit address; the bot waits for the confirmations.", "**3.** L'expéditeur paie l'adresse de dépôt ; le bot attend les confirmations."),
          T("**4.** The receiver delivers what was agreed.", "**4.** Le destinataire donne ce qui était convenu."),
          T("**5.** The sender releases, the bot pays the receiver. 🎉", "**5.** L'expéditeur libère, le bot paie le destinataire. 🎉"),
          T("🚨 The system is **automatic**. If staff or a middleman asks you to pay **their own address**: do not do it and **report it** to an administrator.", "🚨 Le système est **automatique**. Si un staff ou un middleman te demande de payer **sa propre adresse** : ne le fais pas et **signale-le** à un administrateur."),
          T("🛟 A problem at any step? **Call staff**: the deal is frozen until staff decides.", "🛟 Un problème ? **Appeler le staff** : le deal est gelé jusqu'à la décision du staff."),
        ];
  return interaction.reply({ embeds: [new EmbedBuilder().setColor(look.color).setTitle(T("❓  How it works", "❓  Comment ça marche")).setDescription(how.join("\n"))], flags: ephemeral });
}

/* Before a language is chosen, the texts follow the Discord language of the person. */
const userIsFrench = (interaction) => String(interaction.locale || "").toLowerCase().startsWith("fr");
const byUser = (interaction, en, fr) => (userIsFrench(interaction) ? fr : en);
const byLang = (lang, en, fr) => (lang === "fr" ? fr : en);
const topicLang = (channel) => (/:fr$/.test(channel?.topic || "") ? "fr" : "en");

const methodOf = (customId) => (String(customId).split(":")[1] === "paypal" ? "paypal" : "ltc"); // an older panel button is just "open_ticket"

const findOpenTicket = (guild, userId, method) =>
  guild.channels.cache.find(
    (c) => c.type === ChannelType.GuildText && (c.topic?.startsWith(`mm-ticket:${userId}:${method}`) || (method === "ltc" && c.topic === `mm-ticket:${userId}`))
  );

/* Step 1: the person clicked a panel button, ask French or English. */
async function askLanguage(interaction) {
  const method = methodOf(interaction.customId);
  if (method === "paypal") {
    const status = middleman.paypalStatus();
    if (!status.configured) return interaction.reply({ content: byUser(interaction, "❌ PayPal tickets are not available right now.", "❌ Les tickets PayPal ne sont pas disponibles pour le moment."), flags: ephemeral });
    if (!status.available) {
      return interaction.reply({
        content: byUser(interaction, "❌ No PayPal account is available right now (everyone is absent). Please try again later.", "❌ Aucun compte PayPal n'est disponible pour le moment (tout le monde est absent). Réessaie plus tard."),
        flags: ephemeral,
      });
    }
  }
  const existing = findOpenTicket(interaction.guild, interaction.user.id, method);
  if (existing) return interaction.reply({ content: byUser(interaction, `❌ You already have an open ticket: ${existing}`, `❌ Tu as déjà un ticket ouvert : ${existing}`), flags: ephemeral });

  const fr = userIsFrench(interaction);
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`ticket_lang:${method}:fr`).setLabel(fr ? "Français" : "French").setEmoji("🇫🇷").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`ticket_lang:${method}:en`).setLabel(fr ? "Anglais" : "English").setEmoji("🇬🇧").setStyle(ButtonStyle.Primary)
  );
  return interaction.reply({
    content: fr ? "🌍 **Choisis la langue de ton ticket**\nFrançais ou anglais ?" : "🌍 **Choose the language of your ticket**\nFrench or English?",
    components: [row],
    flags: ephemeral,
  });
}

const parseTicketId = (customId) => {
  const [, rawMethod, rawLang] = String(customId).split(":"); // <prefix>:<method>:<fr|en>
  return { method: rawMethod === "paypal" ? "paypal" : "ltc", lang: rawLang === "fr" ? "fr" : "en" };
};

/* Step 2: the language is chosen. Ask the amount range of the deal with a menu (nothing to ask when there are no ranges). */
async function askTier(interaction) {
  const { method, lang } = parseTicketId(interaction.customId);
  const T = (en, fr) => byLang(lang, en, fr);
  if (method === "paypal") {
    const status = middleman.paypalStatus(); // PayPal may have become unavailable since the panel button was clicked
    if (!status.configured) return interaction.update({ content: T("❌ PayPal tickets are not available right now.", "❌ Les tickets PayPal ne sont pas disponibles pour le moment."), components: [] });
    if (!status.available) {
      return interaction.update({
        content: T("❌ No PayPal account is available right now (everyone is absent). Please try again later.", "❌ Aucun compte PayPal n'est disponible pour le moment (tout le monde est absent). Réessaie plus tard."),
        components: [],
      });
    }
  }
  const options = middleman.tierOptions(lang);
  if (options.length <= 1) return openTicket(interaction, method, lang, options.length ? options[0].value : "");

  const menu = new StringSelectMenuBuilder()
    .setCustomId(`ticket_tier:${method}:${lang}`)
    .setPlaceholder(T("Choose an amount range", "Choisis une tranche de montant"))
    .addOptions(options.map((o) => ({ label: o.label, description: o.description, value: o.value })));
  return interaction.update({
    content: T(
      "💰 **How much is your deal?**\nPick the range that matches the amount of your deal.",
      "💰 **Quelle est la somme de ton deal ?**\nChoisis la tranche qui correspond au montant de ton deal."
    ),
    components: [new ActionRowBuilder().addComponents(menu)],
  });
}

/* Step 3: a range is picked in the menu. */
async function openTicketFromMenu(interaction) {
  const { method, lang } = parseTicketId(interaction.customId);
  return openTicket(interaction, method, lang, String(interaction.values?.[0] || ""));
}

/* Step 4: create the ticket, entirely in the chosen language. */
async function openTicket(interaction, method, lang, tierId = "") {
  const T = (en, fr) => byLang(lang, en, fr);
  const options = middleman.tierOptions(lang);
  const tier = options.find((o) => o.value === tierId);
  if (options.length && !tier) return interaction.update({ content: T("❌ Invalid choice.", "❌ Choix invalide."), components: [] });

  await interaction.update({ content: T("⏳ Creating your ticket…", "⏳ Création de ton ticket…"), components: [] });
  const { guild, user } = interaction;

  if (method === "paypal" && !middleman.paypalStatus().available) {
    return interaction.editReply(T("❌ No PayPal account is available right now (everyone is absent). Please try again later.", "❌ Aucun compte PayPal n'est disponible pour le moment (tout le monde est absent). Réessaie plus tard."));
  }
  const existing = findOpenTicket(guild, user.id, method);
  if (existing) return interaction.editReply(T(`❌ You already have an open ticket: ${existing}`, `❌ Tu as déjà un ticket ouvert : ${existing}`));

  const allow = [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.ReadMessageHistory,
    PermissionFlagsBits.AttachFiles,
  ];
  const overwrites = [
    { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
    { id: user.id, allow },
    {
      id: client.user.id,
      allow: [...allow, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageRoles],
    },
  ];
  let pingRoleId = "";
  if (method === "paypal") {
    if (STAFF_ROLE_ID && guild.roles.cache.has(STAFF_ROLE_ID)) overwrites.push({ id: STAFF_ROLE_ID, allow });
    // the role of the amount range sees this ticket (and no other range's tickets)
    const tierRoleId = tier ? middleman.tierRole(tier.value) : "";
    if (tierRoleId && tierRoleId !== STAFF_ROLE_ID && guild.roles.cache.has(tierRoleId)) overwrites.push({ id: tierRoleId, allow });
    pingRoleId = tierRoleId && guild.roles.cache.has(tierRoleId) ? tierRoleId : STAFF_ROLE_ID;
  } else {
    // Litecoin tickets are private: the opener, the person they add, and only the roles given with /access
    for (const id of middleman.accessRoles()) if (guild.roles.cache.has(id)) overwrites.push({ id, allow });
  }

  const parent = CATEGORY_ID ? await guild.channels.fetch(CATEGORY_ID).catch(() => null) : null;
  const safeName = user.username.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 18) || "user";

  const channel = await guild.channels.create({
    name: `${method === "paypal" ? "paypal" : "ltc"}-${tier ? `${tier.slug}-` : ""}${safeName}`,
    type: ChannelType.GuildText,
    parent: parent?.type === ChannelType.GuildCategory ? parent.id : undefined,
    topic: `mm-ticket:${user.id}:${method}:${lang}`,
    permissionOverwrites: overwrites,
  });

  const welcome = new EmbedBuilder()
    .setColor(method === "paypal" ? 0x0070ba : 0x5865f2)
    .setTitle(
      method === "paypal"
        ? T("💙  Your PayPal middleman ticket", "💙  Ton ticket middleman PayPal")
        : T("💱  Your Litecoin middleman ticket", "💱  Ton ticket middleman Litecoin")
    )
    .setDescription(
      T(
        `Welcome ${user}!\nFollow the **deal card** below, it guides you step by step and updates by itself.\n\n🚨 Anything wrong? **Call staff** on the card, the deal is frozen until staff decides.`,
        `Bienvenue ${user} !\nSuis la **carte du deal** ci-dessous, elle te guide étape par étape et se met à jour toute seule.\n\n🚨 Un problème ? **Appelle le staff** sur la carte, le deal est gelé jusqu'à la décision du staff.`
      )
    );
  if (tier) welcome.setDescription(`${welcome.data.description}\n\n${T(`🎚️ Range: **${tier.label}**`, `🎚️ Tranche : **${tier.label}**`)}`);
  const close = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId("ticket_close").setLabel(T("Close ticket", "Fermer le ticket")).setEmoji("🔒").setStyle(ButtonStyle.Secondary)
  );
  await channel.send({
    content: pingRoleId ? `<@&${pingRoleId}> ${user}` : `${user}`,
    embeds: [welcome],
    components: [close],
    allowedMentions: { roles: pingRoleId ? [pingRoleId] : [], users: [user.id] },
  });

  await middleman.openDeal(channel, user, method, lang, tier ? tier.value : "").catch((error) => {
    console.error("Middleman could not start:", error?.message || error);
    return channel.send(T("❌ The middleman could not start. Staff has been pinged.", "❌ Le middleman n'a pas pu démarrer. Le staff est prévenu.")).catch(() => {});
  });

  return interaction.editReply(T(`✅ Ticket created: ${channel}`, `✅ Ticket créé : ${channel}`));
}

async function closeTicket(interaction) {
  const channel = interaction.channel;
  const lang = topicLang(channel);
  const T = (en, fr) => byLang(lang, en, fr);
  if (!channel?.topic?.startsWith("mm-ticket:")) {
    return interaction.reply({ content: T("❌ This is not a middleman ticket.", "❌ Ce n'est pas un ticket middleman."), flags: ephemeral });
  }
  const ownerId = channel.topic.split(":")[1];
  if (interaction.user.id !== ownerId && !middleman.isStaffFor(channel.id, interaction.member)) {
    return interaction.reply({ content: T("❌ Only the ticket owner or staff can close this ticket.", "❌ Seul le propriétaire du ticket ou le staff peut fermer ce ticket."), flags: ephemeral });
  }
  if (middleman.blocksClose(channel.id)) {
    return interaction.reply({ content: T("❌ The deal in this ticket still holds funds. Finish it or refund it first.", "❌ Le deal de ce ticket garde encore des fonds. Termine-le ou rembourse-le d'abord."), flags: ephemeral });
  }
  middleman.forget(channel.id);
  await interaction.deferUpdate().catch(() => {}); // acknowledged with no message: the channel is gone right away
  await tools.transcript(channel, interaction.user).catch(() => false);
  await channel.delete("middleman ticket closed").catch((error) => console.error("⚠️ Could not delete the ticket:", error?.message || error));
}

/* ---------- events ---------- */

const onInteraction = async (interaction) => {
  try {
    if (await middleman.handleInteraction(interaction)) return;
    if (await tools.handleInteraction(interaction)) return;

    if (interaction.isChatInputCommand() && interaction.commandName === "panel") return await postPanel(interaction);
    if (interaction.isButton() && String(interaction.customId).startsWith("panel:")) return await panelButton(interaction);
    if (interaction.isButton() && (interaction.customId === "open_ticket" || interaction.customId.startsWith("open_ticket:"))) return await askLanguage(interaction);
    if (interaction.isButton() && interaction.customId.startsWith("ticket_lang:")) return await askTier(interaction);
    if (interaction.isStringSelectMenu?.() && interaction.customId.startsWith("ticket_tier:")) return await openTicketFromMenu(interaction);
    if (interaction.isButton() && interaction.customId === "ticket_close") return await closeTicket(interaction);
  } catch (error) {
    console.error("Interaction error:", error?.message || error);
    const message = { content: "❌ Something went wrong. Check the bot console.", flags: ephemeral };
    if (interaction.deferred || interaction.replied) await interaction.followUp(message).catch(() => {});
    else await interaction.reply(message).catch(() => {});
  }
};

const onReady = () => {
  console.log(`✅ Logged in as ${client.user.tag}`);
  if (!MIDDLEMAN_ON) return console.log("ℹ️ Middleman off (MIDDLEMAN=on in the .env to turn it on).");
  middleman.init(client, { staffRoleId: STAFF_ROLE_ID, ownerRoleId: "", logChannelId: LOG_CHANNEL_ID, ticketLogChannel: () => tools.logChannelId() });
  refreshPanels().catch(() => {});
  setInterval(() => refreshPanels().catch(() => {}), 5 * 60_000).unref?.();
};

const onInvalidated = () => {
  console.error("❌ Discord session invalidated: restarting the bot.");
  process.exit(1);
};

let toolsAttached = false;
function wire(canReadMessages) {
  client.on(Events.InteractionCreate, onInteraction);
  client.once(Events.ClientReady, onReady);
  client.on(Events.Invalidated, onInvalidated);
  if (!toolsAttached) {
    toolsAttached = true;
    tools.attach(client, canReadMessages);
  }
}

/* The Message Content and Server Members intents must be switched on in the Developer Portal.
   When they are not, the bot starts anyway without them (levels still work, but not anti-links and welcome). */
async function loginWithFallback() {
  wire(tools.ON);
  try {
    await client.login(process.env.DISCORD_TOKEN);
    return;
  } catch (error) {
    if (!tools.ON || !/disallowed intents/i.test(String(error?.message || error))) throw error;
  }
  // without the Presence intent: everything works except the status role
  console.warn("ℹ️ The Presence intent is not enabled: the status role (/supporter statut) is off. Switch it on in the Discord Developer Portal (Bot tab, Privileged Gateway Intents), then restart.");
  await client.destroy().catch(() => {});
  client = new Client({ intents: FULL_INTENTS });
  client.on(Events.InteractionCreate, onInteraction);
  client.once(Events.ClientReady, onReady);
  client.on(Events.Invalidated, onInvalidated);
  tools.attach(client, true);
  try {
    await client.login(process.env.DISCORD_TOKEN);
  } catch (error) {
    if (!/disallowed intents/i.test(String(error?.message || error))) throw error;
    console.warn("⚠️ The Message Content / Server Members intents are not enabled: starting without them. Switch them on in the Discord Developer Portal (Bot tab, Privileged Gateway Intents), then restart.");
    await client.destroy().catch(() => {});
    client = new Client({ intents: BASIC_INTENTS });
    client.on(Events.InteractionCreate, onInteraction);
    client.once(Events.ClientReady, onReady);
    client.on(Events.Invalidated, onInvalidated);
    tools.attach(client, false);
    await client.login(process.env.DISCORD_TOKEN);
  }
}

(async () => {
  try {
    const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_TOKEN);
    await rest.put(Routes.applicationGuildCommands(process.env.CLIENT_ID, process.env.GUILD_ID), {
      body: [
        // the middleman commands only when it is on
        ...(MIDDLEMAN_ON
          ? [
        new SlashCommandBuilder()
          .setName("panel")
          .setDescription("Post a middleman ticket panel here.")
          .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
          .addStringOption((option) =>
            option
              .setName("type")
              .setDescription("Which panel to post (default: Litecoin)")
              .addChoices({ name: "Litecoin (automatic)", value: "ltc" }, { name: "PayPal (manual, checked by staff)", value: "paypal" })
          )
          .toJSON(),
        new SlashCommandBuilder().setName("paypal").setDescription("Manage the PayPal accounts: add, change, remove, set present or absent").setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages).toJSON(),
        new SlashCommandBuilder().setName("access").setDescription("Choose which roles can see the private Litecoin tickets").setDefaultMemberPermissions(PermissionFlagsBits.Administrator).toJSON(),
        new SlashCommandBuilder().setName("tiers").setDescription("Manage the amount ranges and the staff role of each one").setDefaultMemberPermissions(PermissionFlagsBits.Administrator).toJSON(),
            ]
          : []),
        ...tools.commands(),
      ],
    });
    await loginWithFallback();
  } catch (error) {
    console.error("❌ Could not start:", error?.message || error);
    process.exit(1);
  }
})();
