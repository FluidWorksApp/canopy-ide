# Guia do projeto

Como este repositório é organizado e por onde mexer. Escrito em 12/12/2026, sobre a
versão 0.5.28 do Canopy, já sem os recursos que esta versão pessoal não usa.

O projeto é um fork do [Canopy](https://github.com/FluidWorksApp/canopy-ide). Para
os detalhes de cada parte, a documentação original (em inglês) é boa:
[arquitetura](./architecture.md), [núcleo Rust](./core-rust-system.md) e
[testes](./testing-and-coverage.md). Ela ainda cita recursos que foram removidos aqui.

## O que é

Uma IDE desktop feita em volta de agentes de código. Claude Code, Codex e outros
rodam como CLIs de verdade, em terminais de verdade, e o app acrescenta o que falta
a eles: editor, diffs, git, preview, notas, busca e o estado de cada agente.

Ela é feita em Tauri 2. Não é Electron nem fork do VS Code, então **não roda
extensões do VS Code**.

## Como as partes conversam

```text
┌───────────────────────────────┐
│ Interface: React 19 + Vite    │  src/
│ Monaco (editor), terminais    │
└──────────────┬────────────────┘
               │ comandos e eventos do Tauri (src/ipc.ts)
┌──────────────┴────────────────┐
│ Núcleo: Rust                  │  src-tauri/src/
│ processos, arquivos, git, LSP │
└──────┬─────────────────┬──────┘
       │ abre terminais  │ HTTP local com token
┌──────┴───────┐  ┌──────┴──────┐
│ Claude,      ├──┤ canopy-hook │  avisa o app do que o agente
│ Codex, shell │  │             │  faz e dá ferramentas a ele
└──────────────┘  └─────────────┘
```

Duas regras explicam quase toda a organização:

1. **O Rust é dono de tudo que é do sistema.** A interface nunca abre processo nem
   toca em arquivo direto. Ela pede ao Rust.
2. **O que está aberto continua montado.** Trocar de projeto ou aba só esconde a
   tela, para não matar terminais.

## O que foi removido

O foco desta versão é orquestrar agentes e cuidar de vários projetos ao mesmo tempo.
Saíram cerca de 185 mil linhas, 30% do código (de 619 mil para 434 mil, com testes):

- login, times, créditos, chat de equipe, Slack e edição ao vivo
- workspaces na nuvem e agentes em outras máquinas
- portal do celular, túneis, Tailscale e controle remoto da tela
- janela de terminal nativa separada
- atualizador automático e envio anônimo de erros
- automação de release do projeto original

Para recuperar algo, o código original está no commit `b3471d57`.

## Pastas

| Pasta | O que tem | Linhas, com testes |
|---|---|---|
| `src/` | Interface desktop | 281 mil |
| `src-tauri/` | Núcleo Rust e configuração do app | 106 mil |
| `crates/` | Bibliotecas Rust: terminal próprio, processo que mantém terminais vivos, regras dos agentes | 31 mil |
| `shared/` | Estado dos agentes, ícones e componentes básicos | 13 mil |
| `packages/` | Hook dos agentes e o navegador usado no preview | 3 mil |
| `scripts/` | Build e licenças | 2 mil |
| `docs/` | Documentação | |

## Onde mexer

| Para mudar | Comece por |
|---|---|
| Nome, ícone, janela | `src-tauri/tauri.conf.json`, `src-tauri/icons/` |
| Cores e temas | `src/skins/`, `src/index.css` |
| Tela de um projeto: abas, painéis, terminais | `src/components/ProjectView/index.tsx` |
| O que vale para o app todo | `src/App.tsx` |
| Configurações | `src/settings.ts` (valores), `src/components/SettingsDialog.tsx` (tela) |
| Agentes disponíveis e como são abertos | `src/projects.ts` |
| Chat do mascote (Companion) | `src/companionSession.ts`, `src/components/CompanionChat.tsx` |
| Protocolo do chat com os agentes (ACP) | `src/acp/` |
| Terminais | `src-tauri/src/pty.rs`, `src-tauri/src/pty_hosted.rs` |
| Uso, tokens e memória dos agentes | `src-tauri/src/agents.rs`, `src-tauri/src/governor.rs` |
| Git e pull requests | `src-tauri/src/git.rs`, `src/components/PrView.tsx` |
| Ferramentas que os agentes recebem da IDE | `src-tauri/src/context.rs`, `src-tauri/src/bin/canopy_hook.rs` |

Para criar um comando novo do Rust para a interface: escreva a função com
`#[tauri::command]`, registre em `src-tauri/src/lib.rs` e crie a chamada em
`src/ipc.ts`.

## Rodar e testar

Use o Rust **1.99.1**. Com o 1.100 o build quebra, porque ele mudou a estrutura da
pasta `target` e o `tauri-build` 2.6.3 não acompanha.

```sh
rustup override set 1.99.1   # só uma vez, dentro da pasta do projeto
npm install
npm run tauri dev            # abre o app, com recarga automática
```

```sh
npm run typecheck
npm run lint
npm run test
cargo test --manifest-path src-tauri/Cargo.toml --no-default-features
```

## O que o app faz na máquina

Vale saber antes de abrir:

- **Altera a configuração dos agentes.** Adiciona hooks, barra de status e o servidor
  MCP `canopy` em `~/.claude/settings.json`, `~/.claude.json` e `~/.codex/`.
- **Baixa um modelo de IA local** de uns 485 MB para `~/.canopy/system-one`. Vem
  ligado por padrão (`systemOne`).
- **Atualiza os CLIs dos agentes sozinho** (`autoUpdateClis`, ligado por padrão).
- **Guarda os dados em `~/.canopy`**: projetos, sessões, notas, tarefas e busca.
- **Relatório de erros** só sai se você pedir: abre uma issue em `KaykyOne/ztide-ide`, com o
  seu login do `gh`.

## Próximos cortes possíveis

Ainda estão no app. São independentes do foco e podem sair:

| Recurso | Linhas, aproximado |
|---|---|
| Modo "Build" (`src/vibe*`, `src/lens*`) | 23 mil, com testes |
| Emulador e aparelhos Android | 10 mil |
| Ditado por voz | 3,5 mil |
| Modelo de IA local (System One, baixa 485 MB) | 1 mil |

## Pontos de atenção

- **Dois arquivos concentram a interface:** `ProjectView/index.tsx` e `index.css`. Quase
  toda mudança de tela passa por eles. Divida conforme for mexendo.
- **Trazer atualizações do Canopy original** agora dá conflito em quase tudo que foi
  cortado. Melhor copiar correções pontuais do que fazer merge.
- **Identificador** `app.causeconnect.canopy` e a pasta `~/.canopy` continuam os do
  original. Instalar os dois apps faz eles dividirem os mesmos dados.
- **Licença MIT:** pode modificar e distribuir, mantendo o aviso de copyright. O nome e os
  ícones do Canopy não entram nisso.

## Problemas conhecidos no Linux

| Problema | Causa | Situação |
|---|---|---|
| Build falha com "Is a directory" | Rust 1.100 com `tauri-build` 2.6.3 | Contornado com o Rust 1.99.1 |
| Aviso de memória com valor absurdo | `agents.rs` soma cada thread como se fosse um processo | Aberto |
| Uso do Codex some ou aparece errado | Provável: sessões temporárias que o Codex abre para criar títulos são registradas como conversas | Aberto |
| Trocar o modelo do chat não tinha efeito | A escolha só valia na abertura seguinte do app | Corrigido, com seletor no próprio chat |
| Com o sistema em português, o app pode não reconhecer avisos do git, como o de alterações locais que impedem trocar de branch | `git.rs` procura as frases em inglês. Um teste de `sync.rs` falha pelo mesmo motivo, e passa com `LC_ALL=C.UTF-8` | Aberto |
| Em modo dev, o log mostra "Importing a module script failed" | O Vite não acha os arquivos auxiliares do editor Monaco | Aberto |
| Trocar o agente do chat só vale ao reabrir | Nada reinicia a sessão quando essa opção muda | Aberto |
