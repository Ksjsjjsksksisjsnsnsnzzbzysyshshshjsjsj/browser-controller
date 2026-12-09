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
const SOLVER_API_KEY = process.env.SOLVER_API_KEY || '70b94888b8c78839fdeb592c33a4461d';

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

app.get('/health', (req, res) => res.send('ok'));

// ---------- Cloudflare solver ----------
async function solveCloudflare(url) {
  const payload = { mode: 'iuam', url };
  try {
    const r = await axios.post(SOLVER_API_URL, payload, {
      headers: { 'Wuwa-Api-Key': SOLVER_API_KEY },
      timeout: 90000,
    });
    const result = r.data;
    if (result.status === 'completed') {
      return { success: true, token: result.token };
    }
    return { success: false, error: 'Solver status: ' + result.status };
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

  // Detect Cloudflare challenge
  const content = await page.content().catch(() => '');
  const isChallenge = /Just a moment|security verification|cf-chl|Performing security|Cloudflare|verify you are not a bot/i.test(content);

  if (isChallenge) {
    io.emit('status', { msg: 'Cloudflare challenge detected. Solving via API...' });
    const sol = await solveCloudflare(url);
    if (sol.success) {
      io.emit('status', { msg: 'Solver returned token. Applying cookie...' });
      // Apply cf_clearance cookie if present in token (token may be a cookie string)
      try {
        const cookies = await page.context().cookies();
        const cfCookie = cookies.find(c => c.name === 'cf_clearance');
        if (cfCookie) {
          await page.context().addCookies([{ ...cfCookie, value: sol.token }]);
        }
      } catch (e) {}
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      currentUrl = page.url();
    } else {
      io.emit('status', { msg: 'Solver failed: ' + sol.error });
    }
  }
  return currentUrl;
}

async function screenshot() {
  return await page.screenshot({ type: 'jpeg', quality: 60 }).catch(() => null);
}

async function broadcast() {
  if (!page) return;
  const shot = await screenshot();
  if (shot) io.emit('screenshot', shot.toString('base64'));
  io.emit('url', page.url());
}

// ---------- Socket control ----------
io.on('connection', (socket) => {
  socket.emit('status', { msg: 'Connected. Browser idle.' });

  socket.on('goto', async (url) => {
    io.emit('status', { msg: 'Navigating to ' + url });
    const finalUrl = await gotoWithCloudflareBypass(url);
    io.emit('status', { msg: 'Loaded: ' + finalUrl });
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

  socket.on('screenshot', async () => {
    await broadcast();
  });
});

server.listen(PORT, () => {
  console.log('Server running on port ' + PORT);
  launchBrowser().catch(console.error);
});
