# OESC — Reel de lançamento (26 s, 1080×1920 @ 60 fps)

Reel vertical (pt-BR) sobre o **OESC — Observatório da Economia Espacial
Catarinense** (https://oesc.ufsc.br). Motion design original construído a
partir do conteúdo real do site; nenhuma captura de tela foi usada.

## Estrutura (uma regra visual: a *varredura* do satélite)

| Tempo | Batida | Conteúdo |
|---|---|---|
| 0.0–4.5 | Varredura 1 | Feixe de varredura acende setores: IA, ENERGIA, AGRO, CLIMA, MAR, CIDADES, LOGÍSTICA, DEFESA CIVIL. Linha: “Economia espacial não é só satélite.” |
| 4.5–8.0 | Atores | Nós: UNIVERSIDADES, EMPRESAS, GOVERNO, SOCIEDADE. Linha: “Tudo isso já acontece em Santa Catarina.” |
| 8.0–11.0 | Marca | Nós viram órbita; lockup OESC + subtítulo + kicker FAPESC CP Nº 027/2026 |
| 11.0–17.6 | Verbes | MAPEAR (ripple acende constelação) → CONECTAR (arestas) → PLANEJAR (arco de roadmap). Varredura 2 |
| 17.6–21.2 | Provas | 48 pesquisadores · 6 mesorregiões · 1 rede — com pausa musical |
| 21.2–26.0 | Assinatura | Varredura 3 fecha o anel; “Integrar a rede — oesc.ufsc.br”; hold limpo 2.4 s |

## Fontes verificadas (oesc.ufsc.br, acesso em 2026)

- Missão/verbos Mapear–Conectar–Planejar; setores citados (agricultura, mar,
  defesa civil, telecom, energia, IA, logística, cidades…); “não se restringe
  à construção de satélites”.
- 48 integrantes da equipe; 6 mesorregiões; FAPESC CP Nº 027/2026 – Nova
  Economia Espacial; liderança UFSC / SpaceLab/UFSC; CTA “Integrar a rede”.
- Paleta do CSS do site: #071129, #172033, #255f8f, #7fa8e0, #9fd9eb,
  #42a5c6, #dce3ea, #607086. Tipografia: Roboto + IBM Plex Mono (ambas
  usadas no site), via Google Fonts (OFL).

## Áudio

Trilha e sound design **originais, sintetizados** (`score.py`, numpy) —
sem amostras de terceiros, sem questões de licenciamento. 96 BPM, Lá menor
resolvendo em Dó maior; whoosh da varredura panoramizado L→R; ticks de
ignição posicionados por palavra; pausa em 17.6 s; sparkle no flash do
anel (22.0 s). Alvo web: −14 LUFS, TP < −1 dBTP (loudnorm no mux).

## Rebuild

```bash
python3 score.py                      # out/score.wav
python3 render.py full                # out/video_silent.mp4 (pipe → ffmpeg)
python3 render.py proof 2.5,9.0,24.5  # frames isolados
ffmpeg -i out/video_silent.mp4 -i out/score.wav \
  -c:v copy -c:a aac -b:a 192k \
  -af loudnorm=I=-14:TP=-1.5:LRA=11 \
  -movflags +faststart out/oesc_reel.mp4
```

Requisitos: Python 3.12 + numpy + Pillow, ffmpeg, fontes em `fonts/`.
Frames determinísticos (seed fixa) — qualquer frame é reproduzível por
`render.py proof <t>`.

## Limitações

- Sem captura real do site (escolha do brief: motion design puro).
- Anel/OESC é um lockup conceitual criado para o reel, não o logo oficial
  do projeto (o site não publica um símbolo autônomo).
