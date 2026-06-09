const { createServer } = require('http');
const { parse } = require('url');
const { spawn } = require('child_process');
const httpProxy = require('http-proxy');

const dev = process.env.NODE_ENV !== 'production';
const port = parseInt(process.env.PORT || '3001', 10);
const nextPort = port + 1;
const sfuUrl = process.env.SFU_URL || 'http://sfu:8088';

// Create proxies
const sfuProxy = httpProxy.createProxyServer({
  target: sfuUrl,
  ws: true,
  changeOrigin: true,
});

const nextProxy = httpProxy.createProxyServer({
  target: `http://localhost:${nextPort}`,
  ws: true,
  changeOrigin: true,
});

// Handle proxy errors
sfuProxy.on('error', (err, req, res) => {
  console.error('[SFU Proxy Error]', err.message);
  if (res && typeof res.writeHead === 'function') {
    res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end('Bad Gateway (SFU)');
  }
});

nextProxy.on('error', (err, req, res) => {
  // Silence connection errors during startup/restart
  if (err.code !== 'ECONNREFUSED') {
    console.error('[Next.js Proxy Error]', err.message);
  }
  if (res && typeof res.writeHead === 'function') {
    res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end('Bad Gateway (Next.js)');
  }
});

// Spawn Next.js child process
const nextCmd = 'npx';
const nextArgs = dev 
  ? ['next', 'dev', '--turbopack', '-p', nextPort.toString()]
  : ['next', 'start', '-p', nextPort.toString()];

console.log(`> Spawning Next.js: ${nextCmd} ${nextArgs.join(' ')}`);
const nextProcess = spawn(nextCmd, nextArgs, {
  stdio: 'inherit',
  shell: true,
});

nextProcess.on('exit', (code) => {
  console.log(`> Next.js exited with code ${code}`);
  process.exit(code || 0);
});

// Start proxy server
const server = createServer((req, res) => {
  const parsedUrl = parse(req.url, true);
  const { pathname } = parsedUrl;

  if (pathname.startsWith('/rtc')) {
    sfuProxy.web(req, res);
  } else {
    nextProxy.web(req, res);
  }
});

server.on('upgrade', (req, socket, head) => {
  const parsedUrl = parse(req.url, true);
  const { pathname } = parsedUrl;

  if (pathname.startsWith('/rtc')) {
    sfuProxy.ws(req, socket, head);
  } else {
    nextProxy.ws(req, socket, head);
  }
});

server.listen(port, '0.0.0.0', () => {
  console.log(`> Proxy server listening on port ${port}`);
  console.log(`> Routing /rtc to SFU at ${sfuUrl}`);
  console.log(`> Routing everything else to Next.js on port ${nextPort}`);
});

// Handle termination signals
const shutdown = () => {
  console.log('> Shutting down proxy and Next.js...');
  nextProcess.kill('SIGTERM');
  server.close(() => {
    process.exit(0);
  });
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
