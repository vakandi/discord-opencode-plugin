# Plan de stabilité — plugin vocal Discord

État : 3 décembre 2026. Ce document décrit l'incident du jour, ce qui a été corrigé,
et le plan pour que le vocal reste fiable en usage réel.

## 1. Incident analysé

Chronologie, tirée de `~/.opencode/discord-voice/daemon.log` :

- 15:03:14 — `/start` owner `ses_dc3a95727ffepJ7ounMo3MJIFn`, `wake=gilfoyle`.
- 15:04:08 — transcription « sur mon compte Zen et pas sur mon compte Revolute…
  j'envoie l'argent au Maroc ». Aucun nom de réveil prononcé. Le turn part quand même
  avec `wake=true`.
- 15:04:57 — TTS de 212 caractères : le bot répond tout seul à une conversation privée.
- 15:07:12 — nouveau owner `ses_dc38e16d1ffeFtJgmaE4qiRiRL`, toujours `wake=gilfoyle`.
- 15:08:53 — ASR parfait : « Elia, je te parle, hein, si jamais. Wesh Elia, je te parle. »
  Aucun turn. La gate attend « Gilfoyle ».

Deux causes distinctes, pas une :

1. **Mauvais nom.** Le wake word est le nom de l'agent de la session qui a lancé le vocal
   (`gilfoyle`). Wael appelle « Elia ». Un nom correctement transcrit ne peut donc jamais
   ouvrir la gate.
2. **Faux positif du fallback phonétique.** `Gilfoyle` se réduit au squelette `klfl`.
   L'ancien matcher acceptait n'importe quelle fenêtre de 1 à 3 mots, n'importe où dans la
   phrase, avec 1 édition de budget. « j envoie l » donne `knfl`, distance 1 → réveil.
   C'est la phrase de 15:04.

## 2. Correctifs déjà appliqués

- **Alias de réveil.** `wakeAliases` dans `~/.config/opencode/discord-voice.json`.
  `/start` construit maintenant `[agent, ...alias]` via `setWakeNames`, donc la session
  Gilfoyle écoute « Gilfoyle » **et** « Elia ». Le champ est rechargé sans redémarrer le
  daemon, et documenté dans `README.md` et `config.example.json`.
- **Fallback squelette durci.** Le squelette ne s'applique plus qu'aux deux premiers mots
  de l'utterance, avec un premier mot de 3 lettres minimum, un premier son compatible
  (`firstSoundOk`) et 1 édition maximum. Les noms courts (« Elia ») n'utilisent que les
  variantes exactes.
- **Tests de régression.** La phrase Zen/Revolute → `false`, « J'envoie l'argent au Maroc »
  → `false`, « Elia » → `true`, « Guilfoy » → `true`, bruit ASR (« The », « Where? »,
  « Очень поскольку. ») → `false`. Suite complète : **32/32**.
- **Surface soundboard réduite.** `discord_soundboard` ne fait plus que `list` et `play`.
  Les routes `/soundboard/upload`, `/delete`, `/clear` et les méthodes daemon ont été
  retirées. Les changements de sons passent par un script Discord.js lancé à la main.
  État actuel : 4 Polonais + 4 Refund, 8/8 slots.
- **Daemon rechargé.** Nouveau pid avec le code corrigé ; `/status` expose désormais
  `wakeNames`. Le prochain `/voice-start` appliquera l'agent + les alias.

## 3. Plan de stabilité

### P0 — Réveil fiable

- [x] Alias explicite (agent + `wakeAliases`).
- [x] Fallback phonétique borné (position, premier mot, premier son, une édition).
- [x] Corpus de tests positifs/négatifs dans `test/transcript.test.mjs`.
- [ ] Logger le chemin de match (`exact`, `variante`, `squelette`) et la fenêtre retenue,
      pour pouvoir auditer un faux réveil sans relire tout le transcript.
- [ ] Décider après une semaine de logs si le TTS doit être interdit sur un match
      `squelette` seul. Le fallback sert aux déformations ASR ; il ne doit pas être le
      chemin normal.

### P1 — ASR

- [ ] Épingler le modèle Parakeet et la langue `fr` dans la config ; un modèle vide ou
      changé ne doit pas passer silencieusement.
- [ ] Filtre d'hallucinations sur les fragments courts : « The », « Where? », « Well »,
      cyrillique, moins de 250 ms. Un fragment de bruit ne doit jamais ouvrir la gate.
- [ ] Health check ASR avant de dire que le vocal est prêt ; redémarrer le serveur ASR
      s'il ne répond plus.

### P2 — Cycle de vie du daemon

- [ ] Vérifier le singleton (un seul daemon, un seul port) et le rendre explicite dans
      `/health`.
- [ ] Reconnexion vocale avec backoff si Discord coupe la connexion, au lieu de laisser
      le bot muet.
- [ ] Rotation de `daemon.log` : 10 Mo × 5 fichiers. Actuellement 473 Ko, mais rien ne
      la borne.
- [ ] Watchdog : `/status` sans réponse → redémarrage par `ensureDaemon`, pas de boucle
      infinie.

### P3 — Session et propriétaire

- [ ] Heartbeat de l'owner ; expiration après inactivité (10 min) pour libérer le vocal.
- [ ] `/stop` doit toujours passer, même si l'owner a changé.
- [ ] Aucun TTS sans owner actif ; les réponses vocales restent liées à la session qui a
      lancé le vocal.

### P4 — Surface sonore

- [x] Agent limité à `list`/`play`.
- [x] Aucune route d'écriture exposée.
- [ ] Toute modification du board passe par un script versionné et une confirmation
      humaine. Le mix actuel (4+4) est la référence.

### P5 — Runbook

- « Il n'écoute pas » : `/status` → `wakeNames`, puis `/transcript`, puis les 50 dernières
  lignes du log. Vérifier que le nom prononcé est dans `wakeNames`, que l'ASR produit bien
  le nom, et que l'owner est le bon.
- « Il parle tout seul » : chercher `turn … wake=true` dans le log, comparer le texte au
  nom. Si le match est `squelette`, resserrer le fallback et ajouter la phrase au corpus.
- Redémarrage : `./sync.sh restart-daemon` ; le prochain `/voice-start` démarre le daemon
  avec le code courant. Un changement du plugin lui-même demande un redémarrage d'OpenCode.
- Après chaque changement de wake : `npm test` puis un test live (dire le nom, vérifier le
  turn ; dire une phrase negative, vérifier l'absence de turn).

### P6 — Validation de la prochaine session

1. `/voice-start` depuis la session Elia ou Gilfoyle.
2. `/status` : `wakeNames` doit contenir l'agent et « Elia ».
3. Dire « Elia, tu m'entends ? » → un turn `wake=true` dans le log.
4. Dire la phrase Zen/Revolute → aucun turn.
5. Vérifier qu'aucun TTS ne part sans turn.

## 4. Décisions ouvertes

- Garder « Elia » comme alias permanent, ou le retirer quand le vocal est lancé depuis
  Elia ? Aujourd'hui il est permanent, car c'est le nom que Wael utilise.
- Autoriser le fallback squelette seulement au début de l'utterance, ou exiger le nom
  exact partout ? Le compromis actuel privilégie la précision.
- Rotation des logs : 10 Mo × 5 est une proposition, à ajuster selon l'usage.
