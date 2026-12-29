# Telecomanda AI pentru Everything

Prin ea, un AI (de exemplu Claude) folosește aplicațiile din acest repo: le deschide, le vede, apasă pe butoane, le dă comenzi și lucrează cu fișierele lor. Nu ai nevoie de cont Puter, iar datele rămân pe calculatorul tău.

*In English: an MCP server and command line that let an AI use every app in `src/`. Each tool describes itself in `lib/tools.mjs`.*

## Pornire

Ai nevoie de Node.js 22.12 sau mai nou.

```sh
cd ai-remote
npm install
npx playwright install chromium
```

**Cu Claude Code:** deschide Claude Code în folderul repo-ului. Fișierul `.mcp.json` îi spune unde e telecomanda. Claude te întreabă o dată dacă o poate folosi.

**Din terminal:**

```sh
node cli.mjs                                      # ce știe să facă
node cli.mjs open_app '{"app":"spreadsheet"}'
node cli.mjs commands '{"app":"spreadsheet"}'
node cli.mjs command  '{"app":"spreadsheet","name":"write_cells","input":{"start_cell":"A1","values":[["Salut",1]]}}'
node cli.mjs screenshot '{"app":"spreadsheet"}'
node cli.mjs stop
```

Nu porni în același timp și din terminal, și din Claude Code: folosesc aceleași date.

## Cum lucrează

| Aplicații | Cum le folosește AI-ul |
|---|---|
| spreadsheet, presentation, 3d, parametric, building-design, video-studio, photo-studio, contacts | Prin comenzile făcute de autori pentru AI (`commands`, `command`) |
| Toate | Vede pagina și apasă, scrie, trage (`look`, `act`, `screenshot`) |
| Toate | Lucrează direct cu codul aplicației (`run_js`) |

- **Fișiere comune:** ce salvează o aplicație în `~/Documents` se deschide în alta. Cu `files` aduci un fișier de pe calculator sau scoți unul.
- **Întrebări:** când o aplicație își întreabă AI-ul ceva, cere un fișier sau deschide o fereastră de confirmare, întrebarea apare în `look` și se răspunde cu `answer`.
- **Permisiuni:** unele aplicații cer un „da” înainte să șteargă ceva. Telecomanda nu răspunde singură.

## Setări

| Variabilă | Ce face |
|---|---|
| `EVERYTHING_DATA` | Folderul cu date. Implicit: `.everything-remote` din folderul tău de utilizator |
| `EVERYTHING_HEADED=1` | Arată browserul, ca să vezi ce face AI-ul |

## Ce nu poate

- `assets` nu pornește: codul ei nu e în repo.
- Nu trimite emailuri, nu publică pagini și nu vorbește cu alți oameni. Aplicațiile primesc un refuz, deci nu pot pretinde că au trimis.
- Nu generează poze, video sau voce prin Puter AI.
- `run_js` și `files` au acces la calculatorul tău ca orice program pornit de tine. Dă telecomanda doar unui AI în care ai încredere.

## Verificare

```sh
npm test               # testele
npm run check-apps     # deschide fiecare aplicație, pe rând
```
