# GameBooster

**[Descarregar para Windows](https://github.com/torizzon/gamebooster/releases/latest)** · Projeto de [João Taveira](https://joao-taveira.netlify.app/work/gamebooster)

O Windows pode avisar que não conhece o programa, porque o instalador não tem assinatura paga. Todo o código está nesta página para quem quiser ver o que faz antes de instalar. A aplicação abre sem permissões especiais. Para limpar pastas do sistema ou mudar a prioridade de alguns jogos, carrega em "Abrir como administrador".

Otimizador de PC (Windows) para EA FC 27 e Fortnite, feito em Electron.

## Estrutura

```
gamebooster/
├── package.json
├── main.js        # Processo principal: child_process, fs, handlers IPC
├── diagnostics.js # Diagnóstico, gravador de sessão e otimizações reversíveis
├── preload.js     # contextBridge: API mínima e segura para o frontend
├── renderer.js    # Lógica da interface
├── index.html     # Interface (com Content-Security-Policy)
├── styles.css     # Tema gaming escuro com néon verde
└── README.md
```

## Instalar e arrancar

Requisitos: Windows 10/11 e Node.js 20+ (https://nodejs.org).

Abre o **PowerShell como Administrador** (necessário para Prefetch, Windows\Temp e alterar prioridade de alguns processos):

```powershell
cd caminho\para\gamebooster
npm install
npm start
```

## Gerar instalador (.exe)

```powershell
npm run dist
```

A aplicação abre sem permissão de administrador. O botão "Abrir como administrador" pede-a quando for preciso.

## Para resolver quedas de FPS: como usar

1. **Analisar PC**: mostra RAM, discos, GPU, rede e os processos que mais memória usam.
2. **Gravar sessão**: clica em "Iniciar gravação", abre o jogo, joga 5-10 minutos (inclui os momentos em que travou) e volta à app. A análise indica se o problema foi RAM esgotada, paginação em disco, CPU/GPU/VRAM no limite, disco ocupado ou rede (router vs Internet).
3. **Windows para jogos**: aplica Game Mode e desliga o Game DVR. O valor original é guardado e o botão "Reverter" repõe-no.

4. **VRAM por programa**: lista quanta memória de GPU cada programa usa. Podes selecionar programas e clicar em "Fechar selecionados": a app mostra uma janela de confirmação, fecha normalmente (como o X da janela) e só oferece "forçar fecho" se o programa não fechar. Sistema, drivers, antivírus, launchers/anti-cheat e os próprios jogos nunca aparecem como fecháveis.

Notas: a gravação mede o sistema (não os FPS). A temperatura do CPU/GPU não é lida; usa o HWiNFO64 em paralelo se suspeitares de throttling.

## Notas

- A app só fecha programas se escolheres e confirmares na janela de confirmação (secção VRAM por programa). Os botões de prioridade, limpeza, energia e rede nunca fecham nada.
- Se o Fortnite (Easy Anti-Cheat) recusar a alteração, o resultado aparece na consola da app.
- Para reverter o plano de energia, a app mostra o comando `powercfg /setactive <GUID>` do plano anterior.
- Limpar o Prefetch não ajuda o desempenho (o Windows recria-o e os arranques seguintes ficam ligeiramente mais lentos), por isso vem desmarcado por defeito.
