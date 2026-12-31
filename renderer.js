'use strict';

const logEl = document.getElementById('log');
const adminBadge = document.getElementById('admin-badge');

function timestamp() {
  return new Date().toLocaleTimeString('pt-PT', { hour12: false });
}

// Usa sempre textContent (nunca innerHTML) para evitar injeção de HTML.
function log(text, level = 'info') {
  const line = document.createElement('div');
  line.className = `log-line ${level}`;
  line.textContent = `[${timestamp()}] ${text}`;
  logEl.appendChild(line);
  logEl.scrollTop = logEl.scrollHeight;
}

function logResult(result) {
  if (!result) {
    log('Sem resposta do sistema.', 'error');
    return;
  }
  const level = result.level || (result.ok ? 'ok' : 'error');
  log(result.message || (result.ok ? 'Concluído.' : 'Falhou.'), level);
  (result.details || []).forEach((d) => log(`   ↳ ${d}`, 'detail'));
}

async function withBusy(button, task, busyLabel = 'A executar...') {
  const original = button.textContent;
  button.disabled = true;
  button.classList.add('busy');
  button.textContent = busyLabel;
  try {
    const result = await task();
    logResult(result);
  } catch (err) {
    log(`Erro: ${err && err.message ? err.message : err}`, 'error');
  } finally {
    button.disabled = false;
    button.classList.remove('busy');
    button.textContent = original;
  }
}

function bind(id, task, busyLabel) {
  const btn = document.getElementById(id);
  btn.addEventListener('click', () => withBusy(btn, task, busyLabel));
}

bind('btn-priority', () => {
  log('A procurar FC27.exe e FortniteClient-Win64-Shipping.exe...');
  return window.gameBooster.boostPriority();
});

bind('btn-clean', () => {
  const options = {
    userTemp: document.getElementById('chk-usertemp').checked,
    winTemp: document.getElementById('chk-wintemp').checked,
    prefetch: document.getElementById('chk-prefetch').checked,
  };
  log('A limpar ficheiros temporários...');
  return window.gameBooster.cleanJunk(options);
});

bind('btn-power', () => {
  log('A ativar o plano Alto Desempenho...');
  return window.gameBooster.setPowerPlan();
});

bind('btn-network', () => {
  log('A otimizar a rede (DNS + renovação de IP)...');
  return window.gameBooster.optimizeNetwork();
});

bind('btn-diag', () => {
  log('A analisar o PC (pode demorar uns segundos)...');
  return window.gameBooster.analyzePc();
}, 'A analisar...');

bind('btn-session-start', () => {
  const minutes = Number(document.getElementById('sel-minutes').value) || 5;
  log(`Gravação iniciada (${minutes} min). Abre o FC, joga normalmente e volta aqui. Podes parar antes com "Parar e analisar".`, 'ok');
  document.getElementById('btn-session-stop').disabled = false;
  return window.gameBooster.startSession(minutes).finally(() => {
    document.getElementById('btn-session-stop').disabled = true;
  });
}, 'A gravar...');

document.getElementById('btn-session-stop').addEventListener('click', async () => {
  try {
    logResult(await window.gameBooster.stopSession());
  } catch (err) {
    log(`Erro: ${err && err.message ? err.message : err}`, 'error');
  }
});

bind('btn-admin', () => window.gameBooster.elevate(), 'A pedir permissão...');

const vramList = document.getElementById('vram-list');
const btnVramClose = document.getElementById('btn-vram-close');

function renderVram(items) {
  vramList.textContent = '';
  items.forEach((it) => {
    const row = document.createElement('label');
    row.className = 'vram-row';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = it.name;
    const name = document.createElement('span');
    name.className = 'vram-name';
    name.textContent = it.count > 1 ? `${it.name} (${it.count} processos)` : it.name;
    const mb = document.createElement('span');
    mb.className = 'vram-mb';
    mb.textContent = `${it.mb} MB`;
    row.append(cb, name, mb);
    vramList.appendChild(row);
  });
  btnVramClose.disabled = items.length === 0;
}

bind('btn-vram', async () => {
  log('A ler a VRAM de cada programa...');
  const result = await window.gameBooster.listVram();
  renderVram((result && result.items) || []);
  return result;
}, 'A ler...');

btnVramClose.addEventListener('click', async () => {
  const names = [...vramList.querySelectorAll('input:checked')].map((c) => c.value);
  if (names.length === 0) {
    log('Seleciona primeiro os programas que queres fechar.', 'warn');
    return;
  }
  await withBusy(btnVramClose, async () => {
    log('A pedir confirmação...');
    const result = await window.gameBooster.closeVram(names);
    const fresh = await window.gameBooster.listVram();
    renderVram((fresh && fresh.items) || []);
    return result;
  }, 'A aguardar...');
  btnVramClose.disabled = vramList.children.length === 0;
});

bind('btn-tweaks', () => {
  log('A aplicar otimizações do Windows...');
  return window.gameBooster.applyTweaks();
});

bind('btn-revert', () => {
  log('A repor as definições originais...');
  return window.gameBooster.revertTweaks();
});

document.getElementById('btn-clear-log').addEventListener('click', () => {
  logEl.textContent = '';
});

(async function init() {
  try {
    const status = await window.gameBooster.getStatus();
    if (status && status.ok && status.admin) {
      adminBadge.textContent = 'ADMINISTRADOR';
      adminBadge.classList.add('on');
      log('Aplicação iniciada com privilégios de Administrador.', 'ok');
    } else {
      adminBadge.textContent = 'SEM ADMIN';
      adminBadge.classList.add('off');
      document.getElementById('btn-admin').hidden = false;
      log('Sem privilégios de Administrador: Prefetch, Windows\\Temp e alguns jogos podem não ser alterados.', 'warn');
    }
  } catch (err) {
    log('Não foi possível verificar os privilégios.', 'warn');
  }
  log('Pronto. Escolhe uma otimização.', 'info');
})();
