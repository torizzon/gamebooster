'use strict';

const { spawn } = require('child_process');
const fsp = require('fs/promises');

/* ------------------------------------------------------------------ */
/* Utilitários de estatística                                          */
/* ------------------------------------------------------------------ */

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const asArray = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);

function stats(values) {
  const v = values.filter(isNum).sort((a, b) => a - b);
  if (!v.length) return null;
  const sum = v.reduce((a, b) => a + b, 0);
  return {
    n: v.length,
    min: v[0],
    max: v[v.length - 1],
    avg: sum / v.length,
    p95: v[Math.min(v.length - 1, Math.floor(v.length * 0.95))],
  };
}

const share = (arr, pred) => (arr.length ? arr.filter(pred).length / arr.length : 0);
const pct = (x) => `${Math.round(x * 100)}%`;
const f0 = (x) => Math.round(x);

/* ------------------------------------------------------------------ */
/* 1. Diagnóstico instantâneo do PC                                    */
/* ------------------------------------------------------------------ */

// Usa classes CIM (nomes em inglês, independentes do idioma do Windows).
const SNAPSHOT_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$os = Get-CimInstance Win32_OperatingSystem
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$mods = @(Get-CimInstance Win32_PhysicalMemory | ForEach-Object { [pscustomobject]@{ gb = [math]::Round($_.Capacity / 1GB); speed = $_.Speed; cfg = $_.ConfiguredClockSpeed } })
$gpus = @(Get-CimInstance Win32_VideoController | ForEach-Object { [pscustomobject]@{ name = $_.Name; driver = $_.DriverVersion } })
$disks = @(Get-PhysicalDisk | ForEach-Object { [pscustomobject]@{ name = $_.FriendlyName; type = [string]$_.MediaType; gb = [math]::Round($_.Size / 1GB) } })
$vol = Get-Volume -DriveLetter C
$pf = @(Get-CimInstance Win32_PageFileUsage | ForEach-Object { [pscustomobject]@{ mb = $_.AllocatedBaseSize; used = $_.CurrentUsage } })
$gm = (Get-ItemProperty 'HKCU:\\Software\\Microsoft\\GameBar').AutoGameModeEnabled
$dvr = (Get-ItemProperty 'HKCU:\\System\\GameConfigStore').GameDVR_Enabled
$net = @(Get-NetAdapter | Where-Object { $_.Status -eq 'Up' } | ForEach-Object { [pscustomobject]@{ name = $_.Name; media = [string]$_.PhysicalMediaType; speed = $_.LinkSpeed } })
$topMem = @(Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 8 | ForEach-Object { [pscustomobject]@{ name = $_.ProcessName; mb = [math]::Round($_.WorkingSet64 / 1MB) } })
$topCpu = @(Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Where-Object { $_.Name -ne '_Total' -and $_.Name -ne 'Idle' } | Sort-Object PercentProcessorTime -Descending | Select-Object -First 5 | ForEach-Object { [pscustomobject]@{ name = $_.Name; cpu = $_.PercentProcessorTime } })
$out = [pscustomobject]@{
  totalMB = [math]::Round($os.TotalVisibleMemorySize / 1024)
  freeMB = [math]::Round($os.FreePhysicalMemory / 1024)
  cpu = $cpu.Name
  cores = $cpu.NumberOfCores
  threads = $cpu.NumberOfLogicalProcessors
  mods = $mods
  gpus = $gpus
  disks = $disks
  cFreeGB = [math]::Round($vol.SizeRemaining / 1GB)
  cSizeGB = [math]::Round($vol.Size / 1GB)
  pagefile = $pf
  gameMode = $gm
  gameDvr = $dvr
  net = $net
  topMem = $topMem
  topCpu = $topCpu
}
ConvertTo-Json -InputObject $out -Depth 4 -Compress
`;

function buildSnapshotReport(d) {
  const details = [];
  const warnings = [];
  const ok = [];

  const totalGB = d.totalMB / 1024;
  const usedPct = d.totalMB ? 1 - d.freeMB / d.totalMB : 0;

  // Hardware
  details.push(`CPU: ${d.cpu} (${d.cores} núcleos / ${d.threads} threads)`);
  asArray(d.gpus).forEach((g) => details.push(`GPU: ${g.name} (driver ${g.driver})`));
  details.push(`RAM: ${totalGB.toFixed(1)} GB total, ${pct(usedPct)} em uso agora (${f0(d.freeMB)} MB livres)`);
  asArray(d.disks).forEach((k) => details.push(`Disco: ${k.name} - ${k.type || '?'} ${k.gb} GB`));
  details.push(`Disco C: ${d.cFreeGB} GB livres de ${d.cSizeGB} GB`);

  // RAM
  if (totalGB <= 8.5) {
    warnings.push('RAM: 8 GB é pouco para o FC + Windows + EA app + Discord/browser. É o gargalo mais provável das quedas de FPS.');
  }
  if (usedPct >= 0.75) {
    warnings.push(`RAM: já tens ${pct(usedPct)} ocupada ANTES de abrir o jogo. Vê quais as apps mais pesadas abaixo.`);
  } else {
    ok.push('RAM: ocupação em repouso aceitável.');
  }
  const mods = asArray(d.mods);
  if (mods.length === 1 && totalGB > 4) {
    warnings.push('RAM: só 1 pente detetado (canal único). Dois pentes iguais dão mais largura de banda e menos quedas de FPS.');
  }
  const m0 = mods[0];
  if (m0 && isNum(m0.speed) && isNum(m0.cfg) && m0.cfg + 100 < m0.speed) {
    warnings.push(`RAM: a correr a ${m0.cfg} MHz mas suporta ${m0.speed} MHz. Ativa o XMP na BIOS.`);
  }

  // Paging
  const pf = asArray(d.pagefile);
  if (pf.length === 0) {
    warnings.push('Ficheiro de paginação desativado: com pouca RAM isto causa crashes e travões. Ativa a gestão automática do Windows.');
  }

  // Disco
  if (d.cSizeGB && d.cFreeGB / d.cSizeGB < 0.15) {
    warnings.push('Disco C: com menos de 15% livre (o SSD fica mais lento).');
  }
  const hdd = asArray(d.disks).filter((k) => /hdd|unspecified/i.test(k.type || ''));
  if (hdd.length && !asArray(d.disks).some((k) => /ssd/i.test(k.type || ''))) {
    warnings.push('Não foi detetado SSD. Confirma que o jogo está instalado num SSD.');
  }

  // Windows
  if (d.gameMode === 0) {
    warnings.push('Game Mode do Windows está desligado (podes ligar nas otimizações abaixo).');
  }
  if (d.gameDvr === 1 || d.gameDvr == null) {
    warnings.push('Captura em segundo plano do Xbox Game Bar pode estar ativa (podes desligar nas otimizações abaixo).');
  }

  // Rede
  const net = asArray(d.net);
  net.forEach((n) => details.push(`Rede: ${n.name} - ${n.media || '?'} (${n.speed || '?'})`));
  if (net.some((n) => /802\.11|wireless|wi-?fi/i.test(`${n.media} ${n.name}`)) && !net.some((n) => /802\.3|ethernet/i.test(n.media))) {
    warnings.push('Estás em Wi-Fi. Para jogos online, cabo Ethernet elimina a maior parte do lag e dos picos de ping.');
  }

  // Top processos (apenas informativo; nada é fechado)
  details.push('Mais memória: ' + asArray(d.topMem).map((p) => `${p.name} ${p.mb}MB`).join(', '));
  details.push('Mais CPU agora: ' + asArray(d.topCpu).map((p) => `${p.name} ${p.cpu}%`).join(', '));

  const lines = [
    ...warnings.map((w) => `⚠ ${w}`),
    ...ok.map((o) => `✔ ${o}`),
    ...details,
  ];
  return {
    ok: true,
    level: warnings.length ? 'warn' : 'ok',
    message: warnings.length
      ? `Diagnóstico concluído: ${warnings.length} ponto(s) de atenção.`
      : 'Diagnóstico concluído: sem problemas óbvios.',
    details: lines,
  };
}

/* ------------------------------------------------------------------ */
/* 2. Gravador de sessão (mede enquanto jogas)                         */
/* ------------------------------------------------------------------ */

function buildSessionScript(seconds) {
  return `
$ErrorActionPreference = 'SilentlyContinue'
$dur = ${Number(seconds)}
$gw = (Get-NetRoute -DestinationPrefix '0.0.0.0/0' | Sort-Object RouteMetric | Select-Object -First 1).NextHop
$png = New-Object System.Net.NetworkInformation.Ping
function Ping-Ms($h) {
  if (-not $h) { return $null }
  try {
    $r = $png.Send($h, 800)
    if ($r.Status -eq 'Success') { return [int]$r.RoundtripTime } else { return -1 }
  } catch { return -1 }
}
# Memória total da placa gráfica principal, para comparar com o que o jogo usa.
$vt = (Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*' | ForEach-Object { $_.'HardwareInformation.qwMemorySize' } | Measure-Object -Maximum).Maximum
$sw = [Diagnostics.Stopwatch]::StartNew()
while ($sw.Elapsed.TotalSeconds -lt $dur) {
  $t0 = $sw.ElapsedMilliseconds
  $cpu = (Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'").PercentProcessorTime
  $mem = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory
  $dsk = (Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk -Filter "Name='_Total'").PercentDiskTime
  $gpu = (Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine | Where-Object { $_.Name -like '*engtype_3D*' } | Measure-Object UtilizationPercentage -Sum).Sum
  $vram = (Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory | Measure-Object DedicatedUsage -Maximum).Maximum
  $pgw = Ping-Ms $gw
  $pnet = Ping-Ms '1.1.1.1'
  [pscustomobject]@{
    t = [int]$sw.Elapsed.TotalSeconds
    cpu = $cpu
    availMB = $mem.AvailableMBytes
    commit = $mem.PercentCommittedBytesInUse
    pages = $mem.PagesPersec
    disk = $dsk
    gpu = $gpu
    vramMB = if ($vram) { [math]::Round($vram / 1MB) } else { $null }
    vramTotalMB = if ($vt) { [math]::Round($vt / 1MB) } else { $null }
    gw = $pgw
    net = $pnet
  } | ConvertTo-Json -Compress
  $left = 1000 - ($sw.ElapsedMilliseconds - $t0)
  if ($left -gt 0) { Start-Sleep -Milliseconds $left }
}
`;
}

function analyzeSession(samples) {
  const minutes = samples.length / 60;
  const details = [];
  const problems = [];

  const col = (k) => samples.map((s) => s[k]).filter(isNum);

  // CPU
  const cpu = stats(col('cpu'));
  if (cpu) {
    details.push(`CPU: média ${f0(cpu.avg)}%, máx ${f0(cpu.max)}%`);
    const hot = share(samples.filter((s) => isNum(s.cpu)), (s) => s.cpu >= 95);
    if (hot >= 0.1) problems.push(`CPU a 95%+ durante ${pct(hot)} do tempo (apps em segundo plano a competir com o jogo).`);
  }

  // RAM
  const avail = stats(col('availMB'));
  const commit = stats(col('commit'));
  if (avail) {
    details.push(`RAM livre: mínimo ${f0(avail.min)} MB, média ${f0(avail.avg)} MB`);
    if (avail.min < 800) {
      problems.push(`RAM esgotada: chegou a ter só ${f0(avail.min)} MB livres. É causa típica de quedas de FPS.`);
    }
  }
  if (commit) {
    details.push(`Memória comprometida: máx ${f0(commit.max)}%`);
    if (commit.max >= 90) problems.push(`Memória comprometida chegou a ${f0(commit.max)}%: o Windows foi obrigado a usar o disco como RAM.`);
  }

  // Paging (hard faults) - o sintoma clássico de stutter por falta de RAM
  const pages = stats(col('pages'));
  if (pages) {
    details.push(`Paginação: média ${f0(pages.avg)} págs/s, pico ${f0(pages.max)} págs/s`);
    const heavy = share(samples.filter((s) => isNum(s.pages)), (s) => s.pages >= 500);
    if (heavy >= 0.05) problems.push(`Muita paginação em disco em ${pct(heavy)} do tempo (picos de ${f0(pages.max)} págs/s): coincide com travadinhas por falta de RAM.`);
  }

  // Disco
  const disk = stats(col('disk'));
  if (disk) {
    details.push(`Disco: média ${f0(disk.avg)}%, máx ${f0(disk.max)}%`);
    const busy = share(samples.filter((s) => isNum(s.disk)), (s) => s.disk >= 90);
    if (busy >= 0.05) problems.push(`Disco a 90%+ em ${pct(busy)} do tempo (algo está a ler/escrever muito: updates, antivírus, OneDrive...).`);
  }

  // GPU
  const gpu = stats(col('gpu').map((x) => Math.min(100, x)));
  if (gpu) {
    details.push(`GPU (3D): média ${f0(gpu.avg)}%, p95 ${f0(gpu.p95)}%`);
    if (gpu.p95 >= 98) problems.push('GPU no limite (≥98%): baixa texturas/sombras/anti-aliasing no jogo ou limita os FPS.');
  }
  const vram = stats(col('vramMB'));
  if (vram) {
    const total = stats(col('vramTotalMB'));
    const limit = total && total.max > 0 ? total.max : null;
    details.push(`VRAM: máx ${f0(vram.max)} MB${limit ? ` de ${f0(limit)} MB` : ''}`);
    if (limit && vram.max / limit >= 0.9) problems.push('VRAM quase cheia (90% ou mais): baixa a qualidade das texturas no FC, é causa comum de engasgos.');
  }

  // Rede
  const gw = samples.map((s) => s.gw).filter((v) => v !== null && v !== undefined && isNum(v));
  const net = samples.map((s) => s.net).filter((v) => v !== null && v !== undefined && isNum(v));
  const loss = (arr) => (arr.length ? arr.filter((v) => v < 0).length / arr.length : 0);
  const ok = (arr) => arr.filter((v) => v >= 0);

  let gwBad = false;
  if (gw.length) {
    const g = stats(ok(gw));
    const gl = loss(gw);
    if (g) details.push(`Ping ao router: média ${f0(g.avg)} ms, máx ${f0(g.max)} ms, perdas ${pct(gl)}`);
    gwBad = gl >= 0.01 || (g && g.p95 >= 20);
    if (gwBad) problems.push(`Rede local instável (router: picos de ${g ? f0(g.max) : '?'} ms, ${pct(gl)} perdas). Normalmente é Wi-Fi: usa cabo Ethernet.`);
  }
  if (net.length) {
    const n = stats(ok(net));
    const nl = loss(net);
    if (n) details.push(`Ping à Internet (1.1.1.1): média ${f0(n.avg)} ms, máx ${f0(n.max)} ms, perdas ${pct(nl)}`);
    const netBad = nl >= 0.02 || (n && (n.p95 >= 80 || n.max - n.min >= 150));
    if (netBad && !gwBad) problems.push('O router responde bem mas a ligação à Internet oscila: o problema está no operador/rota (não no teu PC). Reinicia o router ou contacta o operador.');
  }

  const level = problems.length ? 'warn' : 'ok';
  const message = problems.length
    ? `Sessão analisada (${minutes.toFixed(1)} min): ${problems.length} problema(s) encontrados.`
    : `Sessão analisada (${minutes.toFixed(1)} min): o sistema esteve estável. A causa deve estar no jogo (definições gráficas, servidores ou anti-cheat).`;
  return {
    ok: true,
    level,
    message,
    details: [...problems.map((p) => `⚠ ${p}`), ...details],
  };
}

/* ------------------------------------------------------------------ */
/* 3. Otimizações reversíveis do Windows (apenas HKCU, sem admin)       */
/* ------------------------------------------------------------------ */

const TWEAKS = [
  { id: 'gamemode', label: 'Game Mode ligado', key: 'HKCU\\Software\\Microsoft\\GameBar', name: 'AutoGameModeEnabled', value: 1 },
  { id: 'allowgm', label: 'Game Mode permitido', key: 'HKCU\\Software\\Microsoft\\GameBar', name: 'AllowAutoGameMode', value: 1 },
  { id: 'gamedvr', label: 'Game DVR desligado', key: 'HKCU\\System\\GameConfigStore', name: 'GameDVR_Enabled', value: 0 },
  { id: 'appcapture', label: 'Captura em segundo plano desligada', key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\GameDVR', name: 'AppCaptureEnabled', value: 0 },
];

/* ------------------------------------------------------------------ */
/* 4. VRAM por programa + fecho com confirmação do utilizador           */
/* ------------------------------------------------------------------ */

// Nunca aparecem como fecháveis: sistema, drivers, antivírus, launchers e anti-cheat dos jogos, jogos e esta app.
const PROTECTED_NAMES = new Set([
  'system', 'idle', 'registry', 'smss', 'csrss', 'wininit', 'winlogon', 'services', 'lsass', 'svchost',
  'explorer', 'dwm', 'fontdrvhost', 'audiodg', 'ctfmon', 'sihost', 'runtimebroker', 'taskhostw',
  'searchhost', 'startmenuexperiencehost', 'shellexperiencehost', 'textinputhost', 'conhost',
  'msmpeng', 'nissrv', 'securityhealthservice', 'securityhealthsystray',
  'eadesktop', 'eabackgroundservice', 'ealauncher', 'origin', 'epicgameslauncher', 'fortnitelauncher',
  'battleye', 'beservice', 'electron', 'gamebooster', 'powershell', 'cmd', 'taskmgr',
]);
const PROTECTED_PREFIXES = ['easyanticheat', 'eaanticheat', 'nvidia', 'nvdisplay', 'nvcontainer', 'nvcplui', 'amd', 'radeon', 'igfx', 'intel'];
const PROTECTED_REGEX = [/^fc\d+/i, /^fifa/i, /^fortniteclient/i];

function isProtected(name, pid) {
  const n = String(name || '').toLowerCase();
  if (!n || pid === process.pid) return true;
  if (PROTECTED_NAMES.has(n)) return true;
  if (PROTECTED_PREFIXES.some((p) => n.startsWith(p))) return true;
  return PROTECTED_REGEX.some((re) => re.test(n));
}

// Soma a memória de GPU dedicada por PID (contadores do Windows 10 1709+), apenas da sessão do utilizador.
const VRAM_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$sid = (Get-Process -Id $PID).SessionId
$mem = @{}
Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory | ForEach-Object {
  if ($_.Name -match 'pid_(\\d+)_') {
    $id = [int]$Matches[1]
    $mem[$id] = [double]$mem[$id] + [double]$_.DedicatedUsage
  }
}
$out = @()
foreach ($k in $mem.Keys) {
  $p = Get-Process -Id $k
  if ($p -and $p.SessionId -eq $sid) {
    $out += [pscustomobject]@{ pid = [int]$k; name = $p.ProcessName; mb = [math]::Round($mem[$k] / 1MB) }
  }
}
ConvertTo-Json -InputObject @($out) -Compress
`;

function buildCloseScript(pids) {
  const ids = pids.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 4).join(',');
  return `
$ErrorActionPreference = 'SilentlyContinue'
$ids = @(${ids})
foreach ($i in $ids) { $p = Get-Process -Id $i; if ($p) { [void]$p.CloseMainWindow() } }
Start-Sleep -Seconds 6
$still = @()
foreach ($i in $ids) { if (Get-Process -Id $i) { $still += $i } }
ConvertTo-Json -InputObject @($still) -Compress
`;
}

function buildForceScript(pids) {
  const ids = pids.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 4).join(',');
  return `
$ErrorActionPreference = 'SilentlyContinue'
$ids = @(${ids})
foreach ($i in $ids) { Stop-Process -Id $i -Force }
Start-Sleep -Milliseconds 800
$still = @()
foreach ($i in $ids) { if (Get-Process -Id $i) { $still += $i } }
ConvertTo-Json -InputObject @($still) -Compress
`;
}

function parseJsonArray(text) {
  const parsed = JSON.parse(text || '[]');
  return Array.isArray(parsed) ? parsed : parsed == null ? [] : [parsed];
}

module.exports = function registerDiagnostics({ handle, run, runPowerShell, backupFile, confirm }) {
  /** Devolve processos agrupados por nome, só os que NÃO são protegidos. */
  async function collectVram() {
    const r = await runPowerShell(VRAM_SCRIPT, { timeout: 30000 });
    if (!r.ok) throw new Error(r.stderr || r.error || 'PowerShell falhou');
    const rows = parseJsonArray(r.stdout);

    const groups = new Map();
    let protectedMB = 0;
    let totalMB = 0;
    for (const row of rows) {
      const mb = Number(row.mb) || 0;
      totalMB += mb;
      if (isProtected(row.name, row.pid)) {
        protectedMB += mb;
        continue;
      }
      const key = String(row.name).toLowerCase();
      const g = groups.get(key) || { name: row.name, mb: 0, pids: [] };
      g.mb += mb;
      g.pids.push(Number(row.pid));
      groups.set(key, g);
    }
    const items = [...groups.values()]
      .filter((g) => g.mb >= 20)
      .sort((a, b) => b.mb - a.mb)
      .slice(0, 20);
    return { items, protectedMB, totalMB };
  }

  handle('vram:list', async () => {
    let data;
    try {
      data = await collectVram();
    } catch (err) {
      return { ok: false, level: 'error', message: `Não foi possível ler a VRAM: ${err.message}`, items: [] };
    }
    if (data.totalMB === 0) {
      return {
        ok: true,
        level: 'warn',
        message: 'O Windows não devolveu dados de VRAM por programa (precisa de Windows 10 versão 1709+ e driver de GPU atual).',
        items: [],
      };
    }
    return {
      ok: true,
      level: 'ok',
      message: `VRAM dedicada em uso: ${data.totalMB} MB (${data.protectedMB} MB em programas protegidos; ${data.items.length} programa(s) podem ser fechados).`,
      details: data.items.map((g) => `${g.name}: ${g.mb} MB${g.pids.length > 1 ? ` (${g.pids.length} processos)` : ''}`),
      items: data.items.map((g) => ({ name: g.name, mb: g.mb, count: g.pids.length })),
    };
  });

  handle('vram:close', async (names) => {
    if (!Array.isArray(names) || names.length === 0) {
      return { ok: false, level: 'warn', message: 'Não selecionaste nenhum programa.' };
    }
    const wanted = new Set(names.slice(0, 50).map((n) => String(n).toLowerCase()));

    // Reconsulta o estado real: o frontend nunca decide quais PIDs são fechados.
    let data;
    try {
      data = await collectVram();
    } catch (err) {
      return { ok: false, level: 'error', message: `Não foi possível validar os programas: ${err.message}` };
    }
    const targets = data.items.filter((g) => wanted.has(g.name.toLowerCase()));
    if (targets.length === 0) {
      return { ok: true, level: 'warn', message: 'Esses programas já não estão a usar VRAM (ou estão protegidos). Nada foi fechado.' };
    }

    const list = targets.map((g) => `• ${g.name} (${g.mb} MB)`).join('\n');
    const answer = await confirm({
      message: 'Fechar estes programas para libertar VRAM?',
      detail: `${list}\n\nSerão fechados normalmente (como se clicasses no X). Guarda primeiro o que estiver aberto: trabalho não guardado pode perder-se.`,
      buttons: ['Fechar', 'Cancelar'],
    });
    if (answer !== 0) {
      return { ok: true, level: 'info', message: 'Cancelado. Nada foi fechado.' };
    }

    const nameByPid = new Map();
    targets.forEach((g) => g.pids.forEach((p) => nameByPid.set(p, g.name)));
    const pids = [...nameByPid.keys()];

    const closeRes = await runPowerShell(buildCloseScript(pids), { timeout: 40000 });
    if (!closeRes.ok) {
      return { ok: false, level: 'error', message: `Falha ao fechar: ${closeRes.stderr || closeRes.error}` };
    }
    let still = [];
    try {
      still = parseJsonArray(closeRes.stdout).map(Number);
    } catch (_) {
      still = [];
    }

    const closedNames = new Set(targets.map((g) => g.name));
    still.forEach((p) => closedNames.delete(nameByPid.get(p)));
    const details = [];
    [...closedNames].forEach((n) => details.push(`${n}: fechado`));

    if (still.length) {
      const stuckNames = [...new Set(still.map((p) => nameByPid.get(p)).filter(Boolean))];
      const force = await confirm({
        message: 'Alguns programas não fecharam normalmente',
        detail: `${stuckNames.map((n) => `• ${n}`).join('\n')}\n\nEstes programas costumam ficar na bandeja do sistema. Queres forçar o fecho? Dados não guardados perdem-se.`,
        buttons: ['Forçar fecho', 'Deixar abertos'],
      });
      if (force === 0) {
        const fr = await runPowerShell(buildForceScript(still), { timeout: 20000 });
        let left = [];
        try {
          left = fr.ok ? parseJsonArray(fr.stdout).map(Number) : still;
        } catch (_) {
          left = still;
        }
        stuckNames.forEach((n) => {
          const open = left.some((p) => nameByPid.get(p) === n);
          details.push(open ? `${n}: não foi possível fechar (pode precisar de Administrador)` : `${n}: fechado à força`);
        });
      } else {
        stuckNames.forEach((n) => details.push(`${n}: deixado aberto`));
      }
    }

    return {
      ok: true,
      level: 'ok',
      message: 'Concluído. Só fechei o que confirmaste.',
      details,
    };
  });

  async function queryReg(key, name) {
    const r = await run('reg', ['query', key, '/v', name], { timeout: 8000 });
    if (!r.ok) return { exists: false };
    const m = /REG_DWORD\s+0x([0-9a-f]+)/i.exec(r.stdout);
    return m ? { exists: true, data: parseInt(m[1], 16) } : { exists: false };
  }

  async function readBackup() {
    try {
      return JSON.parse(await fsp.readFile(backupFile, 'utf8'));
    } catch (_) {
      return {};
    }
  }

  async function writeBackup(obj) {
    await fsp.writeFile(backupFile, JSON.stringify(obj, null, 2), 'utf8');
  }

  // --- Diagnóstico instantâneo
  handle('diag:analyze', async () => {
    const r = await runPowerShell(SNAPSHOT_SCRIPT, { timeout: 45000 });
    if (!r.ok) return { ok: false, level: 'error', message: `Falha no diagnóstico: ${r.stderr || r.error}` };
    let data;
    try {
      data = JSON.parse(r.stdout);
    } catch (_) {
      return { ok: false, level: 'error', message: 'Resposta inválida do PowerShell no diagnóstico.' };
    }
    return buildSnapshotReport(data);
  });

  // --- Gravador de sessão
  let session = null;

  handle('session:start', (minutesArg) => {
    if (session) {
      return { ok: false, level: 'warn', message: 'Já existe uma gravação em curso.' };
    }
    const minutes = Math.min(30, Math.max(1, Math.round(Number(minutesArg)) || 5));
    const seconds = minutes * 60;
    const encoded = Buffer.from(buildSessionScript(seconds), 'utf16le').toString('base64');

    return new Promise((resolve) => {
      const samples = [];
      let buffer = '';
      let stderr = '';
      let stopped = false;
      let child;

      try {
        child = spawn(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
          { windowsHide: true }
        );
      } catch (err) {
        resolve({ ok: false, level: 'error', message: `Não foi possível iniciar a gravação: ${err.message}` });
        return;
      }

      session = { child, stop: () => { stopped = true; try { child.kill(); } catch (_) { /* ignora */ } } };
      const safety = setTimeout(() => session && session.stop(), (seconds + 90) * 1000);

      child.stdout.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          try {
            samples.push(JSON.parse(line));
          } catch (_) { /* linha inválida ignorada */ }
        }
      });
      child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });

      const finish = () => {
        clearTimeout(safety);
        session = null;
        // Ignora as primeiras 2 amostras (contadores CIM começam a zeros).
        const usable = samples.slice(2);
        if (usable.length < 10) {
          resolve({
            ok: false,
            level: 'warn',
            message: stopped
              ? 'Gravação interrompida cedo demais (menos de 10 segundos). Joga pelo menos 1-2 minutos antes de parar.'
              : `A gravação não produziu dados. ${stderr.trim()}`.trim(),
          });
          return;
        }
        resolve(analyzeSession(usable));
      };

      child.on('error', (err) => {
        clearTimeout(safety);
        session = null;
        resolve({ ok: false, level: 'error', message: `Erro na gravação: ${err.message}` });
      });
      child.on('close', finish);
    });
  });

  handle('session:stop', () => {
    if (!session) return { ok: true, level: 'warn', message: 'Não há nenhuma gravação em curso.' };
    session.stop();
    return { ok: true, level: 'info', message: 'A parar a gravação e a analisar os dados...' };
  });

  // --- Otimizações do Windows
  handle('tweaks:apply', async () => {
    const backup = await readBackup();
    const details = [];
    let failed = 0;

    for (const t of TWEAKS) {
      if (!(t.id in backup)) {
        backup[t.id] = await queryReg(t.key, t.name); // guarda o valor original só uma vez
      }
      const r = await run('reg', ['add', t.key, '/v', t.name, '/t', 'REG_DWORD', '/d', String(t.value), '/f'], { timeout: 8000 });
      if (r.ok) {
        details.push(`${t.label}: aplicado`);
      } else {
        failed += 1;
        details.push(`${t.label}: falhou (${r.stderr || r.error})`);
      }
    }

    try {
      await writeBackup(backup);
    } catch (err) {
      details.push(`Aviso: não foi possível guardar a cópia de segurança (${err.message}). A reversão pode não funcionar.`);
    }

    return {
      ok: failed === 0,
      level: failed === 0 ? 'ok' : 'warn',
      message: failed === 0
        ? 'Otimizações do Windows aplicadas. Podem ser revertidas com o botão "Reverter".'
        : 'Algumas otimizações falharam.',
      details,
    };
  });

  handle('tweaks:revert', async () => {
    const backup = await readBackup();
    const ids = Object.keys(backup);
    if (!ids.length) {
      return { ok: true, level: 'warn', message: 'Não há nada para reverter.' };
    }

    const details = [];
    let failed = 0;
    for (const t of TWEAKS) {
      const orig = backup[t.id];
      if (!orig) continue;
      const r = orig.exists
        ? await run('reg', ['add', t.key, '/v', t.name, '/t', 'REG_DWORD', '/d', String(orig.data), '/f'], { timeout: 8000 })
        : await run('reg', ['delete', t.key, '/v', t.name, '/f'], { timeout: 8000 });
      if (r.ok) {
        details.push(`${t.label}: valor original reposto`);
        delete backup[t.id];
      } else {
        // Se o valor já não existe, o objetivo foi atingido.
        if (!orig.exists && /unable to find|n[aã]o foi poss[ií]vel localizar/i.test(`${r.stderr} ${r.stdout}`)) {
          delete backup[t.id];
          details.push(`${t.label}: já estava no estado original`);
        } else {
          failed += 1;
          details.push(`${t.label}: falhou (${r.stderr || r.error})`);
        }
      }
    }

    try {
      await writeBackup(backup);
    } catch (_) { /* ignora */ }

    return {
      ok: failed === 0,
      level: failed === 0 ? 'ok' : 'warn',
      message: failed === 0 ? 'Definições do Windows repostas como estavam.' : 'Reversão concluída com avisos.',
      details,
    };
  });
};
