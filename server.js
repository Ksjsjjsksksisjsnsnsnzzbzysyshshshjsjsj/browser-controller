const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { chromium } = require('playwright');
const axios = require('axios');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 10000;
const SOLVER_API_URL = process.env.SOLVER_API_URL || 'https://cantarellasolver.me/task';
const SOLVER_API_KEY = process.env.SOLVER_API_KEY;
const SOLVER_MODE = process.env.SOLVER_MODE || 'auto';
const SOLVER_SITEKEY = process.env.SOLVER_SITEKEY || '';

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

app.get('/health', (req, res) => res.send('ok'));

// ---------- Cloudflare solver ----------
async function solveCloudflare(url, mode, sitekey) {
  if (!SOLVER_API_KEY) {
    return { success: false, error: 'SOLVER_API_KEY is not configured on Render.' };
  }
  if (!['turnstile', 'iuam'].includes(mode)) {
    return { success: false, error: 'Resolved solver mode must be turnstile or iuam.' };
  }
  const payload = { mode, url };
  if (mode === 'turnstile') {
    const resolvedSitekey = sitekey || SOLVER_SITEKEY;
    if (!resolvedSitekey) {
      return { success: false, error: 'Turnstile sitekey not found. Set SOLVER_SITEKEY in Render.' };
    }
    payload.sitekey = resolvedSitekey;
  }
  try {
    const r = await axios.post(SOLVER_API_URL, payload, {
      headers: { 'Wuwa-Api-Key': SOLVER_API_KEY },
      timeout: 90000,
    });
    const result = r.data;
    if (result?.status === 'completed' && typeof result.token === 'string' && result.token.trim()) {
      return { success: true, token: result.token };
    }
    return { success: false, error: 'Solver status: ' + (result?.status || 'missing status or token') };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

// ---------- Browser management ----------
let browser = null;
let page = null;
let currentUrl = 'about:blank';

async function launchBrowser() {
  if (browser && browser.isConnected()) return;
  browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-blink-features=AutomationControlled',
      '--no-zygote',
      '--single-process',
    ],
  });
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 800 },
    locale: 'en-US',
  });
  await context.addInitScript(() => {
    // Hide automation traces
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    window.chrome = { runtime: {} };
  });
  page = await context.newPage();
  page.on('console', (msg) => io.emit('console', msg.text()));
  page.on('requestfailed', (req) => io.emit('console', '[FAIL] ' + req.url()));
  console.log('Browser launched');
}

async function gotoWithCloudflareBypass(url) {
  await launchBrowser();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  currentUrl = page.url();

  const content = await page.content().catch(() => '');
  const pageInfo = await page.evaluate(() => ({
    title: document.title,
    text: (document.body?.innerText || '').slice(0, 4000),
    sitekey: document.querySelector('[data-sitekey]')?.getAttribute('data-sitekey') || '',
    hasTurnstileResponse: Boolean(document.querySelector('[name="cf-turnstile-response"]')),
  })).catch(() => ({}));
  const challengeText = `${pageInfo.title || ''}\n${pageInfo.text || ''}\n${content}`;
  const isChallenge = /Just a moment|security verification|cf-chl|Performing security|Cloudflare|verify you are not a bot/i.test(challengeText);
  let solverMode = SOLVER_MODE;

  if (isChallenge) {
    const isFullPageInterstitial = /Performing security verification|Just a moment|verify you are not a bot|checking your browser/i.test(challengeText);
    if (solverMode === 'auto') {
      solverMode = isFullPageInterstitial
        ? 'iuam'
        : ((pageInfo.sitekey || SOLVER_SITEKEY || pageInfo.hasTurnstileResponse) ? 'turnstile' : 'iuam');
    }
    const sitekey = pageInfo.sitekey || SOLVER_SITEKEY;
    io.emit('status', { msg: `Detected ${solverMode} challenge. Calling solver...` });
    const sol = await solveCloudflare(url, solverMode, sitekey);
    if (sol.success && solverMode === 'turnstile') {
      try {
        const count = await applyTurnstileResponse(sol.token);
        if (!count) {
          io.emit('status', { msg: 'Solver returned a token, but this page has no cf-turnstile-response field.' });
          return currentUrl;
        }
        io.emit('status', { msg: 'Turnstile token inserted. Submit the site form to validate it.' });
      } catch (e) {
        io.emit('status', { msg: 'Could not apply Turnstile token: ' + e.message });
        return currentUrl;
      }
    } else if (sol.success && solverMode === 'iuam') {
      try {
        const target = new URL(url);
        await page.context().addCookies([{
          name: 'cf_clearance',
          value: String(sol.token),
          domain: target.hostname,
          path: '/',
          secure: target.protocol === 'https:',
          httpOnly: true,
          sameSite: target.protocol === 'https:' ? 'None' : 'Lax',
        }]);
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
        currentUrl = page.url();
      } catch (e) {
        io.emit('status', { msg: 'Could not apply solver token: ' + e.message });
        return currentUrl;
      }
    } else {
      io.emit('status', { msg: 'Solver failed: ' + sol.error });
      return currentUrl;
    }
  }
  if (!isChallenge || solverMode === 'iuam') {
    io.emit('status', { msg: 'Loaded: ' + currentUrl });
  }
  return currentUrl;
}

async function screenshot() {
  return await page.screenshot({ type: 'jpeg', quality: 60 }).catch(() => null);
}

async function applyTurnstileResponse(token) {
  return page.evaluate((value) => {
    const fields = document.querySelectorAll('input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]');
    fields.forEach((field) => {
      field.value = value;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
    });
    return fields.length;
  }, token);
}

async function broadcast() {
  if (!page) return;
  const shot = await screenshot();
  if (shot) io.emit('snapshot', shot.toString('base64'));
  io.emit('url', page.url());
}

// ---------- Socket control ----------
io.on('connection', (socket) => {
  socket.emit('status', { msg: 'Connected. Browser idle.' });
  if (page) broadcast();

  socket.on('goto', async (url) => {
    io.emit('status', { msg: 'Navigating to ' + url });
    await gotoWithCloudflareBypass(url);
    await broadcast();
  });

  socket.on('navigate', async (url) => {
    await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(() => {});
    currentUrl = page.url();
    await broadcast();
  });

  socket.on('click', async (x, y) => {
    if (!page) return;
    await page.mouse.click(x, y).catch(() => {});
    await broadcast();
  });

  socket.on('type', async (text) => {
    if (!page) return;
    await page.keyboard.type(text).catch(() => {});
    await broadcast();
  });

  socket.on('press', async (key) => {
    if (!page) return;
    await page.keyboard.press(key).catch(() => {});
    await broadcast();
  });

  socket.on('scroll', async (dx, dy) => {
    if (!page) return;
    await page.mouse.wheel(dx, dy).catch(() => {});
    await broadcast();
  });

  socket.on('back', async () => {
    await page.goBack().catch(() => {});
    currentUrl = page.url();
    await broadcast();
  });

  socket.on('forward', async () => {
    await page.goForward().catch(() => {});
    currentUrl = page.url();
    await broadcast();
  });

  socket.on('reload', async () => {
    await page.reload().catch(() => {});
    currentUrl = page.url();
    await broadcast();
  });

  socket.on('eval', async (code) => {
    try {
      const result = await page.evaluate(code);
      io.emit('evalResult', String(result));
    } catch (e) {
      io.emit('evalResult', 'Error: ' + e.message);
    }
  });

  socket.on('snapshot', async () => {
    await broadcast();
  });
});

server.listen(PORT, () => {
  console.log('Server running on port ' + PORT);
  launchBrowser().catch(console.error);
});
