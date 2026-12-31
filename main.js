'use strict';

const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const os = require('os');
const fsp = require('fs/promises');
const { pathToFileURL } = require('url');
const { execFile } = require('child_process');

const IS_WIN = process.platform === 'win32';
const INDEX_PATH = path.join(__dirname, 'index.html');
const INDEX_URL = pathToFileURL(INDEX_PATH).href;

// Nomes de processo (sem .exe, como o PowerShell os espera).
// Lista fixa no código: nunca vem do frontend, por isso não há injeção de comandos.
const GAME_PROCESSES = ['FC27', 'FortniteClient-Win64-Shipping'];

// GUID oficial do plano "Alto Desempenho" do Windows.
const HIGH_PERFORMANCE_GUID = '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c';

/* ------------------------------------------------------------------ */
/* Utilitários                                                         */
/* ------------------------------------------------------------------ */

/**
 * Executa um executável SEM shell (execFile) -> sem interpolação de strings.
 * Nunca rejeita: devolve sempre { ok, code, stdout, stderr, error }.
 */
function run(file, args = [], { timeout = 30000 } = {}) {
  return new Promise((resolve) => {
    try {
      execFile(
        file,
        args,
        { windowsHide: true, timeout, maxBuffer: 2 * 1024 * 1024 },
        (error, stdout, stderr) => {
          resolve({
            ok: !error,
            code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
            stdout: String(stdout || '').trim(),
            stderr: String(stderr || '').trim(),
            error: error ? error.message : null,
          });
        }
      );
    } catch (err) {
      resolve({ ok: false, code: 1, stdout: '', stderr: '', error: err.message });
    }
  });
}

function runPowerShell(script, opts) {
  // -EncodedCommand (UTF-16LE em Base64) evita qualquer problema de aspas/escape.
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    opts
  );
}

function extractGuid(text) {
  const m = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(text || '');
  return m ? m[0].toLowerCase() : null;
}

function extractPlanName(text) {
  const m = /\(([^)]+)\)\s*$/m.exec(text || '');
  return m ? m[1] : null;
}

/** Regista um handler IPC com validação do remetente e try/catch global. */
function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      const senderUrl = event.senderFrame ? event.senderFrame.url : '';
      if (senderUrl !== INDEX_URL) {
        return { ok: false, message: 'Pedido recusado: origem não autorizada.' };
      }
      if (!IS_WIN) {
        return { ok: false, message: 'Esta aplicação só funciona no Windows.' };
      }
      return await fn(...args);
    } catch (err) {
      return { ok: false, message: `Erro inesperado: ${err && err.message ? err.message : err}` };
    }
  });
}

/* ------------------------------------------------------------------ */
/* 0. Estado do sistema (admin?)                                       */
/* ------------------------------------------------------------------ */

async function isAdmin() {
  // fltmc só funciona com privilégios elevados.
  const r = await run('fltmc', [], { timeout: 8000 });
  return r.ok;
}

handle('system:status', async () => ({
  ok: true,
  platform: process.platform,
  admin: await isAdmin(),
}));

/** Volta a abrir a aplicação com permissão de administrador. O Windows pergunta sempre antes. */
handle('system:elevate', async () => {
  if (!app.isPackaged) {
    return { ok: false, level: 'warn', message: 'Em desenvolvimento, abre o terminal como Administrador e corre npm start.' };
  }
  const exe = process.execPath.replace(/'/g, "''");
  app.releaseSingleInstanceLock();
  const r = await runPowerShell(`Start-Process -FilePath '${exe}' -Verb RunAs -ErrorAction Stop`, { timeout: 120000 });
  if (!r.ok) {
    app.requestSingleInstanceLock();
    return { ok: false, level: 'warn', message: 'A permissão não foi dada. A aplicação continua aberta sem ela.' };
  }
  setTimeout(() => app.quit(), 300);
  return { ok: true, message: 'A abrir como Administrador...' };
});

/* ------------------------------------------------------------------ */
/* 1. Prioridade de jogo (VIP CPU)                                     */
/* ------------------------------------------------------------------ */

const PRIORITY_SCRIPT = `
$ErrorActionPreference = 'Stop'
$names = @(${GAME_PROCESSES.map((n) => `'${n}'`).join(',')})
$out = @()
foreach ($n in $names) {
  $procs = @(Get-Process -Name $n -ErrorAction SilentlyContinue)
  if ($procs.Count -eq 0) {
    $out += [pscustomobject]@{ name = $n; pid = 0; status = 'not_running'; detail = '' }
    continue
  }
  foreach ($p in $procs) {
    try {
      $p.PriorityClass = [System.Diagnostics.ProcessPriorityClass]::High
      $p.Refresh()
      $out += [pscustomobject]@{ name = $n; pid = $p.Id; status = 'ok'; detail = [string]$p.PriorityClass }
    } catch {
      $out += [pscustomobject]@{ name = $n; pid = $p.Id; status = 'error'; detail = $_.Exception.Message }
    }
  }
}
ConvertTo-Json -InputObject $out -Compress
`;

handle('boost:priority', async () => {
  const r = await runPowerShell(PRIORITY_SCRIPT, { timeout: 20000 });
  if (!r.ok) {
    return { ok: false, message: `Falha ao executar o PowerShell: ${r.stderr || r.error}` };
  }

  let items;
  try {
    const parsed = JSON.parse(r.stdout);
    items = Array.isArray(parsed) ? parsed : [parsed];
  } catch (err) {
    return { ok: false, message: 'Resposta inválida do PowerShell.' };
  }

  const running = items.filter((i) => i.status !== 'not_running');
  if (running.length === 0) {
    return {
      ok: true,
      level: 'warn',
      message: 'Nenhum jogo detetado (FC27.exe / FortniteClient-Win64-Shipping.exe). Abre o jogo e tenta outra vez.',
      details: [],
    };
  }

  const details = running.map((i) =>
    i.status === 'ok'
      ? `${i.name}.exe (PID ${i.pid}): prioridade ${i.detail}`
      : `${i.name}.exe (PID ${i.pid}): não foi possível alterar - ${i.detail}`
  );
  const failed = running.filter((i) => i.status === 'error').length;

  return {
    ok: failed === 0,
    level: failed === 0 ? 'ok' : 'warn',
    message:
      failed === 0
        ? 'Prioridade Alta aplicada com sucesso. Nenhuma outra aplicação foi fechada.'
        : 'Alguns processos não aceitaram a alteração (tenta executar como Administrador).',
    details,
  };
});

/* ------------------------------------------------------------------ */
/* 2. Limpeza de lixo                                                  */
/* ------------------------------------------------------------------ */

function newStats() {
  return { files: 0, dirs: 0, bytes: 0, skipped: 0, accessDenied: false };
}

/**
 * Apaga o CONTEÚDO de uma pasta (nunca a pasta em si).
 * Ficheiros em uso (EBUSY/EPERM/EACCES) são ignorados e a limpeza continua.
 * Não segue links simbólicos/junções (apaga só o link).
 */
async function cleanDirContents(dir, stats) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'EPERM' || err.code === 'EACCES') stats.accessDenied = true;
    stats.skipped += 1;
    return;
  }

  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    try {
      if (entry.isDirectory()) {
        await cleanDirContents(full, stats);
        try {
          await fsp.rmdir(full);
          stats.dirs += 1;
        } catch (_) {
          stats.skipped += 1; // pasta ainda com ficheiros em uso
        }
      } else {
        let size = 0;
        try {
          size = (await fsp.lstat(full)).size;
        } catch (_) {
          /* ignora */
        }
        await fsp.unlink(full);
        stats.files += 1;
        stats.bytes += size;
      }
    } catch (err) {
      // EBUSY, EPERM, EACCES, ENOENT... -> ignora e continua
      if (err.code === 'EACCES') stats.accessDenied = true;
      stats.skipped += 1;
    }
  }
}

function isSafeCleanTarget(dir) {
  if (!dir || typeof dir !== 'string') return false;
  const resolved = path.resolve(dir);
  // Nunca limpar a raiz de uma unidade nem caminhos muito curtos.
  if (path.parse(resolved).root === resolved || resolved.length < 8) return false;
  const base = path.basename(resolved).toLowerCase();
  return ['temp', 'tmp', 'prefetch'].includes(base);
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value.toFixed(1)} ${units[i]}`;
}

handle('clean:junk', async (options = {}) => {
  const winDir = process.env.SystemRoot || 'C:\\Windows';
  const targets = [];
  if (options.userTemp) targets.push({ label: '%TEMP%', dir: os.tmpdir() });
  if (options.winTemp) targets.push({ label: 'C:\\Windows\\Temp', dir: path.join(winDir, 'Temp') });
  if (options.prefetch) targets.push({ label: 'Prefetch', dir: path.join(winDir, 'Prefetch') });

  if (targets.length === 0) {
    return { ok: false, level: 'warn', message: 'Seleciona pelo menos uma pasta para limpar.' };
  }

  const details = [];
  let totalBytes = 0;
  let totalFiles = 0;
  let anyDenied = false;

  for (const t of targets) {
    if (!isSafeCleanTarget(t.dir)) {
      details.push(`${t.label}: ignorada (caminho considerado inseguro).`);
      continue;
    }
    const stats = newStats();
    await cleanDirContents(t.dir, stats);
    totalBytes += stats.bytes;
    totalFiles += stats.files;
    anyDenied = anyDenied || stats.accessDenied;
    details.push(
      `${t.label}: ${stats.files} ficheiros removidos (${formatBytes(stats.bytes)}), ${stats.skipped} ignorados (em uso/protegidos).`
    );
  }

  return {
    ok: true,
    level: anyDenied ? 'warn' : 'ok',
    message: `Limpeza concluída: ${totalFiles} ficheiros, ${formatBytes(totalBytes)} libertados.` +
      (anyDenied ? ' Algumas pastas exigem Administrador.' : ''),
    details,
  };
});

/* ------------------------------------------------------------------ */
/* 3. Plano de energia                                                 */
/* ------------------------------------------------------------------ */

handle('power:highPerformance', async () => {
  const before = await run('powercfg', ['/getactivescheme']);
  const previousGuid = extractGuid(before.stdout);
  const previousName = extractPlanName(before.stdout);

  if (previousGuid === HIGH_PERFORMANCE_GUID) {
    return { ok: true, level: 'ok', message: 'O plano "Alto Desempenho" já está ativo.' };
  }

  let result = await run('powercfg', ['/setactive', HIGH_PERFORMANCE_GUID]);

  if (!result.ok) {
    // Em alguns PCs (portáteis / Modern Standby) o plano está oculto: cria-o a partir do esquema base.
    const dup = await run('powercfg', ['/duplicatescheme', HIGH_PERFORMANCE_GUID]);
    const newGuid = extractGuid(dup.stdout);
    if (!dup.ok || !newGuid) {
      return {
        ok: false,
        level: 'error',
        message: 'Não foi possível ativar o plano Alto Desempenho neste sistema.',
        details: [dup.stderr || dup.error || result.stderr || result.error].filter(Boolean),
      };
    }
    result = await run('powercfg', ['/setactive', newGuid]);
    if (!result.ok) {
      return {
        ok: false,
        level: 'error',
        message: 'Plano criado, mas não foi possível ativá-lo.',
        details: [result.stderr || result.error].filter(Boolean),
      };
    }
  }

  const details = [];
  if (previousGuid) {
    details.push(`Plano anterior: ${previousName || 'desconhecido'} (${previousGuid})`);
    details.push(`Para reverter: powercfg /setactive ${previousGuid}`);
  }
  return { ok: true, level: 'ok', message: 'Plano de energia alterado para "Alto Desempenho".', details };
});

/* ------------------------------------------------------------------ */
/* 4. Otimização de rede                                               */
/* ------------------------------------------------------------------ */

handle('network:optimize', async () => {
  const details = [];

  const flush = await run('ipconfig', ['/flushdns'], { timeout: 15000 });
  details.push(flush.ok ? 'Cache DNS limpa.' : `Falha no flushdns: ${flush.stderr || flush.error}`);

  const release = await run('ipconfig', ['/release'], { timeout: 30000 });
  details.push(
    release.ok
      ? 'IP libertado.'
      : 'Release ignorado (adaptador sem DHCP ou sem permissões).'
  );

  const renew = await run('ipconfig', ['/renew'], { timeout: 60000 });
  details.push(renew.ok ? 'IP renovado.' : `Falha ao renovar IP: ${renew.stderr || renew.error}`);

  const ok = flush.ok && renew.ok;
  return {
    ok,
    level: ok ? 'ok' : 'warn',
    message: ok
      ? 'Rede otimizada. A ligação pode ter caído alguns segundos durante a renovação do IP.'
      : 'Otimização de rede concluída com avisos (tenta executar como Administrador).',
    details,
  };
});

/* ------------------------------------------------------------------ */
/* 5. Diagnóstico, gravador de sessão e otimizações reversíveis        */
/* ------------------------------------------------------------------ */

require('./diagnostics')({
  handle,
  run,
  runPowerShell,
  backupFile: path.join(app.getPath('userData'), 'tweaks-backup.json'),
  // Janela nativa de confirmação: devolve o índice do botão escolhido (-1 se falhar).
  confirm: async ({ message, detail, buttons }) => {
    try {
      const parent = BrowserWindow.getAllWindows()[0];
      const res = await dialog.showMessageBox(parent, {
        type: 'question',
        title: 'GameBooster',
        message,
        detail,
        buttons,
        defaultId: buttons.length - 1,
        cancelId: buttons.length - 1,
        noLink: true,
      });
      return res.response;
    } catch (_) {
      return -1;
    }
  },
});

/* ------------------------------------------------------------------ */
/* Janela                                                              */
/* ------------------------------------------------------------------ */

function createWindow() {
  const win = new BrowserWindow({
    width: 980,
    height: 760,
    minWidth: 820,
    minHeight: 640,
    backgroundColor: '#0a0e0f',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  win.setMenu(null);

  // Bloqueia navegação e novas janelas.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());

  win.loadFile(INDEX_PATH);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const [win] = BrowserWindow.getAllWindows();
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.whenReady().then(() => {
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
