// Worker Cloudflare qui reçoit les soumissions du formulaire de contact
// (en plus de Formspree, qui reste le chemin principal et gère déjà l'email)
// et : 1) les écrit directement dans le Google Sheet "leads" via un compte
// de service Google, 2) envoie une notification Telegram (et WhatsApp si configuré) — sans dépendre
// de Make.com, dont la connexion Google est morte de façon permanente.
//
// Déploiement (~5 minutes, nécessite un compte Cloudflare gratuit) :
//   1. npm install -g wrangler
//   2. cd scripts/cloudflare-worker && wrangler login
//   3. wrangler secret put GOOGLE_SERVICE_ACCOUNT_JSON
//      (coller tout le contenu du fichier
//      "cle api/lyon-ai-studio-prospection-9345a0c6de0b.json")
//   4. wrangler secret put TELEGRAM_BOT_TOKEN (token @BotFather)
//   5. wrangler secret put TELEGRAM_CHAT_ID (chat_id récupéré via getUpdates
//      après avoir envoyé un message au bot une première fois)
//   5b. (optionnel, WhatsApp) wrangler secret put WHATSAPP_PHONE (+33…)
//       et wrangler secret put CALLMEBOT_APIKEY (clé reçue de CallMeBot)
//   5c. (optionnel, Signal) wrangler secret put SIGNAL_PHONE et SIGNAL_APIKEY
//   5d. (optionnel, accusé de réception au client) wrangler secret put
//       GMAIL_USER et GMAIL_APP_PASSWORD (mot de passe d'application Google),
//       ou OVH_SMTP_PASSWORD (mot de passe de contact@lyonaistudio.fr, envoi depuis contact@)
//   6. wrangler deploy
//   7. Noter l'URL affichée (ex. contact-relay.<compte>.workers.dev),
//      la mettre dans src/scripts/contact-form.ts à la place de l'appel
//      direct à Make, puis redéployer le site.
//   8. Partager le Google Sheet "Mes demandes de renseignement" en Éditeur
//      avec claude-sheets@lyon-ai-studio-prospection.iam.gserviceaccount.com
//      (déjà fait au moment de l'écriture de ce script).

import { WorkerMailer } from "worker-mailer";
import { surveillerBoite } from "./surveillance-boite.js";
import { suivreBoite, controleDu, controleQuotidien, etatPublic } from "./sante.js";

const ALLOWED_ORIGIN = "https://lyonaistudio.fr";
const SHEET_TAB = "Feuille 1";

export default {
  // Toutes les 2 minutes : alerte Telegram pour chaque nouvel e-mail reçu sur contact@,
  // alerte si cette surveillance tombe en panne, et contrôle des accès chaque jour à 7 h UTC (sante.js)
  async scheduled(event, env, ctx) {
    const alerter = (texte) => notifyTelegram(env, texte);
    ctx.waitUntil((async () => {
      let erreur = null;
      try { await surveillerBoite(env, alerter); } catch (e) { erreur = e; console.log("surveillance boîte :", String(e)); }
      await suivreBoite(env, alerter, erreur).catch((e) => console.log("santé boîte :", String(e)));
      if (await controleDu(env, event.scheduledTime)) {
        await controleQuotidien(env, { getAccessToken, messageries, envoyerMail }, event.scheduledTime).catch((e) => console.log("contrôle quotidien :", String(e)));
      }
    })());
  },

  async fetch(request, env) {
    if (new URL(request.url).pathname === "/sante") {
      return Response.json(await etatPublic(env), { headers: { "Cache-Control": "no-store" } });
    }


    // Vérification manuelle de la surveillance de la boîte (même secret que les envois internes)
    if (new URL(request.url).pathname === "/interne/boite") {
      const secret = request.headers.get("X-Lais-Secret") || "";
      if (!env.LAIS_SECRET || secret !== env.LAIS_SECRET) return new Response("Forbidden", { status: 403 });
      try { return Response.json({ ok: true, ...(await surveillerBoite(env, (texte) => notifyTelegram(env, texte))) }); }
      catch (e) { return Response.json({ ok: false, erreur: String((e && e.message) || e) }, { status: 502 }); }
    }

    // Envois internes des outils Lyon AI Studio (factures, relances, notifications) :
    // réservés aux appels serveur qui présentent le secret partagé LAIS_SECRET.
    if (new URL(request.url).pathname === "/interne/envoyer") return envoyerInterne(request, env);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders() });
    }
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }

    // Ne bloque pas un attaquant déterminé (l'Origin est falsifiable hors
    // navigateur), mais élimine tout le trafic de rejeu naïf/scripté qui ne
    // prend pas la peine de forger cet en-tête.
    // Origin absent = requête hors navigateur (curl, script) : refusée aussi.
    const origin = request.headers.get("Origin");
    if (origin !== ALLOWED_ORIGIN) {
      return new Response("Forbidden", { status: 403 });
    }

    // Taille : un formulaire réel fait quelques Ko ; au-delà, refus sans lire.
    if (Number(request.headers.get("Content-Length") || 0) > TAILLE_MAX) {
      return new Response("Payload too large", { status: 413, headers: corsHeaders() });
    }
    let brut;
    try { brut = await request.text(); } catch { return new Response("Bad request", { status: 400, headers: corsHeaders() }); }
    if (brut.length > TAILLE_MAX) return new Response("Payload too large", { status: 413, headers: corsHeaders() });

    let payload;
    try {
      payload = nettoyerPayload(JSON.parse(brut));
    } catch {
      return new Response("Invalid JSON", { status: 400, headers: corsHeaders() });
    }

    // Piège à robots : champ caché _gotcha rempli → on fait semblant d'accepter.
    if (payload.piege) return new Response(null, { status: 204, headers: corsHeaders() });

    // Limite de débit (par IP et globale) : protège le Sheet, Telegram et la messagerie.
    const limite = await verifierDebit(env, request.headers.get("CF-Connecting-IP") || "inconnue");
    if (!limite.ok) return new Response("Too many requests", { status: 429, headers: { ...corsHeaders(), "Retry-After": "3600" } });

    // Spam probable : gardé dans le Sheet (rien n'est perdu), signalé, mais sans accusé de réception.
    const suspect = estSuspect(payload);

    try {
      const sa = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON);
      const token = await getAccessToken(sa);

      const now = new Date();
      const date =
        now.toLocaleDateString("fr-FR", { timeZone: "Europe/Paris" }) +
        " " +
        now.toLocaleTimeString("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit" });

      const row = [
        date,
        sanitizeCell(payload["Nom"]),
        sanitizeCell(payload["Prénom"]),
        sanitizeCell(payload["Email"]),
        sanitizeCell(payload["TypeEntreprise"]),
        "",
        sanitizeCell(payload["SecteurActivite"]),
        sanitizeCell(payload["Message"]),
        suspect ? "Spam probable" : "Nouveau",
      ];

      const res = await fetch(
        // RAW (pas USER_ENTERED) : le contenu du formulaire est écrit tel
        // quel, jamais interprété comme une formule par Sheets. Nécessaire
        // car un champ commençant par =, +, - ou @ serait sinon exécuté
        // comme formule (ex. =HYPERLINK(...) pour du phishing, ou pire).
        `https://sheets.googleapis.com/v4/spreadsheets/${env.LEADS_SHEET_ID}/values/${encodeURIComponent(SHEET_TAB)}!A1:append?valueInputOption=RAW`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ values: [row] }),
        }
      );

      // Best-effort : une panne Telegram/WhatsApp ne doit jamais faire
      // échouer la réponse — le Sheet (source de vérité) est déjà écrit.
      // allSettled : l'un des deux canaux en panne n'empêche pas l'autre.
      const text = (suspect ? "⚠️ Spam probable (pas d'accusé de réception envoyé)\n\n" : "") + formatLead(payload);
      await Promise.allSettled([
        notifyTelegram(env, text),
        notifyWhatsApp(env, text),
        notifySignal(env, text),
        suspect ? Promise.resolve() : sendAutoReply(env, payload["Email"]),
      ]);

      return new Response(null, { status: res.ok ? 204 : 502, headers: corsHeaders() });
    } catch {
      return new Response(null, { status: 502, headers: corsHeaders() });
    }
  },
};

// ---- Garde-fous du formulaire public ----
const TAILLE_MAX = 20000; // octets
const LONGUEURS = { "Nom": 100, "Prénom": 100, "Email": 200, "TypeEntreprise": 100, "SecteurActivite": 100, "Message": 5000 };
const MAX_PAR_IP_HEURE = 5;
const MAX_GLOBAL_HEURE = 30;

// Ne garde que les champs attendus, en texte, tronqués à une longueur raisonnable.
function nettoyerPayload(p) {
  if (!p || typeof p !== "object" || Array.isArray(p)) throw new Error("payload");
  const propre = {};
  for (const [cle, max] of Object.entries(LONGUEURS)) {
    const v = p[cle];
    if (typeof v === "string") propre[cle] = v.trim().slice(0, max);
  }
  propre.piege = typeof p._gotcha === "string" && p._gotcha.trim() !== "";
  return propre;
}

// Spam vu en novembre-décembre 2026 : adresses jetables en .my.id (probox.my.id,
// lemail.my.id…), prénom.nom + chiffres, message avec lien. On ne jette rien :
// la demande est seulement marquée et ne reçoit pas d'accusé de réception.
const DOMAINES_SUSPECTS = /(\.my\.id|\.xyz|\.top|\.click|\.icu)$/i;
export function estSuspect(p) {
  const email = String(p["Email"] || "").toLowerCase();
  const domaine = email.split("@")[1] || "";
  const message = String(p["Message"] || "");
  if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email)) return true;
  if (DOMAINES_SUSPECTS.test(domaine)) return true;
  const liens = (message.match(/https?:\/\/|www\./gi) || []).length;
  if (liens >= 3) return true;
  if (liens >= 1 && /\d{4,}@/.test(email)) return true;
  return false;
}

// Compteurs horaires dans le KV ETAT (cohérence « à terme » : la limite est
// approximative, mais suffit à empêcher un envoi en masse). Une requête
// refusée n'écrit rien, pour ne pas épuiser le quota d'écritures du KV.
async function verifierDebit(env, ip) {
  if (!env.ETAT) return { ok: true };
  const heure = Math.floor(Date.now() / 3600000);
  const cleIp = `debit:ip:${ip}:${heure}`;
  const cleTout = `debit:tout:${heure}`;
  const [nIp, nTout] = await Promise.all([env.ETAT.get(cleIp), env.ETAT.get(cleTout)]);
  const a = Number(nIp || 0), b = Number(nTout || 0);
  if (a >= MAX_PAR_IP_HEURE || b >= MAX_GLOBAL_HEURE) return { ok: false };
  await Promise.all([
    env.ETAT.put(cleIp, String(a + 1), { expirationTtl: 7200 }),
    env.ETAT.put(cleTout, String(b + 1), { expirationTtl: 7200 }),
  ]);
  return { ok: true };
}

// Un seul accusé de réception par adresse toutes les 24 h : le relais ne peut
// pas servir à bombarder une adresse de messages venant de contact@.
async function accuseDejaEnvoye(env, email) {
  if (!env.ETAT) return false;
  const cle = `accuse:${email.toLowerCase()}`;
  if (await env.ETAT.get(cle)) return true;
  await env.ETAT.put(cle, "1", { expirationTtl: 86400 });
  return false;
}

// Ceinture-bretelles en plus de valueInputOption=RAW : neutralise un
// caractère de tête qu'un humain qui rouvre/retape la cellule dans Sheets
// pourrait faire réinterpréter comme une formule.
function sanitizeCell(value) {
  const str = value ?? "";
  return /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
}

// ---- Notifications Telegram + WhatsApp + Signal (best-effort, voir l'appel ci-dessus) ----

function formatLead(payload) {
  const nom = [payload["Prénom"], payload["Nom"]].filter(Boolean).join(" ");
  return [
    "🆕 Nouvelle demande — Lyon AI Studio",
    "",
    nom && `Nom : ${nom}`,
    payload["Email"] && `Email : ${payload["Email"]}`,
    payload["TypeEntreprise"] && `Type d'entreprise : ${payload["TypeEntreprise"]}`,
    payload["SecteurActivite"] && `Secteur : ${payload["SecteurActivite"]}`,
    payload["Message"] && `\nMessage :\n${payload["Message"]}`,
  ]
    .filter(Boolean)
    .join("\n");
}

async function notifyTelegram(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text }),
  });
}

// CallMeBot (https://www.callmebot.com/blog/free-api-whatsapp-messages/) :
// service gratuit non officiel pour s'envoyer des WhatsApp à soi-même.
// Inactif tant que les secrets WHATSAPP_PHONE (+33…) et CALLMEBOT_APIKEY
// ne sont pas définis — Telegram reste le canal de secours.
async function notifyWhatsApp(env, text) {
  if (!env.WHATSAPP_PHONE || !env.CALLMEBOT_APIKEY) return;
  const params = new URLSearchParams({
    phone: env.WHATSAPP_PHONE,
    apikey: env.CALLMEBOT_APIKEY,
    text,
  });
  await fetch(`https://api.callmebot.com/whatsapp.php?${params}`);
}

// CallMeBot pour Signal (https://www.callmebot.com/blog/free-api-signal-send-messages/),
// même principe : inactif tant que SIGNAL_PHONE et SIGNAL_APIKEY ne sont
// pas définis (activation : envoyer le message d'autorisation en Signal au
// +34 644 52 74 88).
async function notifySignal(env, text) {
  if (!env.SIGNAL_PHONE || !env.SIGNAL_APIKEY) return;
  const params = new URLSearchParams({
    phone: env.SIGNAL_PHONE,
    apikey: env.SIGNAL_APIKEY,
    text,
  });
  await fetch(`https://signal.callmebot.com/signal/send.php?${params}`);
}

// ---- Messagerie d'envoi ----
// Adresse publique du studio : contact@lyonaistudio.fr (boîte Zimbra chez OVH).
// Si OVH_SMTP_PASSWORD est défini (wrangler secret put OVH_SMTP_PASSWORD), les e-mails
// partent directement de la boîte contact@ via le SMTP d'OVH. Sinon, ils partent du Gmail
// du studio (GMAIL_USER), avec contact@ en adresse de réponse. Si l'envoi par OVH échoue,
// il est refait aussitôt par Gmail : un e-mail (facture, relance) ne reste jamais bloqué.
const CONTACT = "contact@lyonaistudio.fr";
function messageries(env) {
  const l = [];
  if (env.OVH_SMTP_PASSWORD) l.push({ host: env.SMTP_HOST || "smtp.mail.ovh.net", user: CONTACT, pass: env.OVH_SMTP_PASSWORD, from: CONTACT });
  if (env.GMAIL_USER && env.GMAIL_APP_PASSWORD) l.push({ host: "smtp.gmail.com", user: env.GMAIL_USER, pass: env.GMAIL_APP_PASSWORD, from: env.GMAIL_USER });
  return l;
}
async function envoyerMail(env, message) {
  const liste = messageries(env);
  if (!liste.length) throw new Error("messagerie non configurée");
  let derniere;
  for (const m of liste) {
    try {
      const mailer = await WorkerMailer.connect({ host: m.host, port: 465, secure: true, credentials: { username: m.user, password: m.pass }, authType: "plain" });
      try { await mailer.send({ ...message, from: { name: "Lyon AI Studio", email: m.from } }); } finally { await mailer.close(); }
      return m.from;
    } catch (e) { derniere = e; console.log(`envoi via ${m.host} impossible :`, String((e && e.message) || e)); }
  }
  throw derniere;
}

// ---- Accusé de réception envoyé au client, depuis la messagerie du studio ----
// SMTP Gmail + mot de passe d'application (gratuit, 500 envois/jour, les
// réponses du client arrivent directement dans la boîte Gmail). Inactif tant
// que GMAIL_USER et GMAIL_APP_PASSWORD ne sont pas définis.
// Texte volontairement fixe, sans rien recopier du formulaire : le Worker ne
// peut pas servir à envoyer un contenu choisi par un tiers.

const EMAIL_RE = /^[^\s@<>"]{1,64}@[^\s@<>"]{1,190}\.[a-z]{2,}$/i;

const AUTO_REPLY_SUBJECT = "Votre demande a bien été reçue — Lyon AI Studio";

const AUTO_REPLY_TEXT = `Bonjour,

Nous vous remercions pour votre message et l'intérêt que vous portez à Lyon AI Studio.

Votre demande a bien été enregistrée. Elle sera lue personnellement et vous recevrez une réponse par email sous 48 heures ouvrées.

LES PROCHAINES ÉTAPES
1. Prise de contact — nous étudions votre demande et revenons vers vous.
2. Échange — un point ensemble pour bien comprendre votre activité et votre besoin.
3. Proposition — une solution et un devis détaillés, sans engagement.
4. Réalisation — mise en place, formation et 30 jours de suivi inclus.

Vous souhaitez compléter votre demande ? Il vous suffit de répondre directement à cet email.

Bien cordialement,

L'équipe Lyon AI Studio
HVTB Company
Lyon AI Studio — Création de sites web & agents IA
contact@lyonaistudio.fr
https://lyonaistudio.fr
Du lundi au vendredi, de 9h à 18h

---
Ce message vous est envoyé automatiquement suite à votre demande sur lyonaistudio.fr.`;

const STEPS = [
  ["Prise de contact", "Nous étudions votre demande et revenons vers vous."],
  ["Échange", "Un point ensemble pour bien comprendre votre activité et votre besoin."],
  ["Proposition", "Une solution et un devis détaillés, sans engagement."],
  ["Réalisation", "Mise en place, formation et 30 jours de suivi inclus."],
];

const AUTO_REPLY_HTML = `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${AUTO_REPLY_SUBJECT}</title></head>
<body style="margin:0;padding:0;background:#f4f4f5;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:32px 12px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:12px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
  <tr><td style="background:#0a0a0a;padding:24px 32px;">
    <span style="font-size:20px;font-weight:bold;color:#ffffff;letter-spacing:.3px;">Lyon AI Studio</span><br>
    <span style="font-size:13px;color:#aaaaaa;">Création de sites web &amp; agents IA</span>
  </td></tr>
  <tr><td style="height:4px;background:#e6003a;line-height:4px;font-size:0;">&nbsp;</td></tr>
  <tr><td style="padding:32px 32px 8px;font-size:15px;line-height:1.6;">
    <p style="margin:0 0 16px;">Bonjour,</p>
    <p style="margin:0 0 16px;">Nous vous remercions pour votre message et l'intérêt que vous portez à Lyon AI Studio.</p>
    <p style="margin:0 0 24px;">Votre demande a bien été enregistrée. Elle sera lue personnellement et vous recevrez une réponse par email <strong>sous 48&nbsp;heures ouvrées</strong>.</p>
  </td></tr>
  <tr><td style="padding:0 32px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e5e7eb;border-radius:8px;">
      <tr><td style="padding:20px 20px 4px;font-size:12px;font-weight:bold;letter-spacing:1px;color:#e6003a;text-transform:uppercase;">Les prochaines étapes</td></tr>
      ${STEPS.map(([title, desc], i) => `<tr><td style="padding:10px 20px;">
        <table role="presentation" cellpadding="0" cellspacing="0"><tr>
          <td valign="top" style="width:28px;"><span style="display:inline-block;width:22px;height:22px;line-height:22px;border-radius:11px;background:#0a0a0a;color:#ffffff;font-size:12px;font-weight:bold;text-align:center;">${i + 1}</span></td>
          <td style="font-size:14px;line-height:1.5;"><strong>${title}</strong><br><span style="color:#4b5563;">${desc}</span></td>
        </tr></table>
      </td></tr>`).join("")}
      <tr><td style="height:10px;line-height:10px;font-size:0;">&nbsp;</td></tr>
    </table>
  </td></tr>
  <tr><td style="padding:24px 32px 8px;font-size:15px;line-height:1.6;">
    <p style="margin:0 0 24px;">Vous souhaitez compléter votre demande&nbsp;? Il vous suffit de répondre directement à cet email.</p>
    <p style="margin:0 0 4px;">Bien cordialement,</p>
  </td></tr>
  <tr><td style="padding:8px 32px 32px;">
    <table role="presentation" cellpadding="0" cellspacing="0"><tr>
      <td style="border-left:3px solid #e6003a;padding-left:14px;font-size:14px;line-height:1.6;">
        <strong style="font-size:15px;">L'équipe Lyon AI Studio</strong><br>
        <span style="color:#4b5563;">HVTB Company</span><br>
        <a href="mailto:contact@lyonaistudio.fr" style="color:#e6003a;text-decoration:none;">contact@lyonaistudio.fr</a><br>
        <a href="https://lyonaistudio.fr" style="color:#e6003a;text-decoration:none;">lyonaistudio.fr</a><br>
        <span style="color:#6b7280;font-size:13px;">Du lundi au vendredi, de 9h à 18h</span>
      </td>
    </tr></table>
  </td></tr>
  <tr><td style="background:#f9fafb;border-top:1px solid #e5e7eb;padding:16px 32px;font-size:12px;line-height:1.5;color:#9ca3af;">
    Ce message vous est envoyé automatiquement suite à votre demande sur lyonaistudio.fr.
  </td></tr>
</table>
</td></tr></table>
</body></html>`;

async function sendAutoReply(env, email) {
  if (!messageries(env).length) return;
  if (!email || !EMAIL_RE.test(email)) return;
  if (await accuseDejaEnvoye(env, email)) return;
  await envoyerMail(env, {
    to: { email },
    reply: { email: CONTACT },
    subject: AUTO_REPLY_SUBJECT,
    text: AUTO_REPLY_TEXT,
    html: AUTO_REPLY_HTML,
  });
}

// ---- Envois internes (outils lais-outils.pages.dev) ----
// Corps JSON : { canal: "email", a, sujet, texte, html, repondreA } ou { canal: "telegram", texte }
async function envoyerInterne(request, env) {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const secret = request.headers.get("X-Lais-Secret") || "";
  if (!env.LAIS_SECRET || secret.length !== env.LAIS_SECRET.length || secret !== env.LAIS_SECRET) {
    return new Response("Forbidden", { status: 403 });
  }
  let m;
  try { m = await request.json(); } catch { return new Response("Invalid JSON", { status: 400 }); }
  try {
    if (m.canal === "telegram") {
      await notifyTelegram(env, String(m.texte || "").slice(0, 3500));
      return Response.json({ ok: true });
    }
    if (m.canal === "email") {
      if (!messageries(env).length) return Response.json({ ok: false, erreur: "messagerie non configurée" }, { status: 503 });
      if (!m.a || !EMAIL_RE.test(m.a) || !m.sujet) return Response.json({ ok: false, erreur: "destinataire ou sujet invalide" }, { status: 400 });
      const expediteur = await envoyerMail(env, {
        to: { email: m.a },
        reply: { email: m.repondreA && EMAIL_RE.test(m.repondreA) ? m.repondreA : CONTACT },
        subject: String(m.sujet).slice(0, 200),
        text: String(m.texte || ""),
        html: m.html ? String(m.html) : undefined,
      });
      return Response.json({ ok: true, expediteur });
    }
    return Response.json({ ok: false, erreur: "canal inconnu" }, { status: 400 });
  } catch (err) {
    return Response.json({ ok: false, erreur: String((err && err.message) || err) }, { status: 502 });
  }
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

// ---- Auth compte de service Google, via Web Crypto (pas de node:crypto en Worker) ----

async function getAccessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const claims = {
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/spreadsheets",
    aud: sa.token_uri,
    iat: now,
    exp: now + 3600,
  };
  const enc = (obj) => base64url(new TextEncoder().encode(JSON.stringify(obj)));
  const unsigned = `${enc(header)}.${enc(claims)}`;

  const key = await importPrivateKey(sa.private_key);
  const sigBuf = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(unsigned)
  );
  const jwt = `${unsigned}.${base64url(new Uint8Array(sigBuf))}`;

  const res = await fetch(sa.token_uri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });
  const data = await res.json();
  if (!data.access_token) throw new Error("token exchange failed");
  return data.access_token;
}

function base64url(bytes) {
  let str = "";
  for (const b of bytes) str += String.fromCharCode(b);
  return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function importPrivateKey(pem) {
  const body = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----/, "")
    .replace(/\s+/g, "");
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return crypto.subtle.importKey(
    "pkcs8",
    bytes.buffer,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
}
