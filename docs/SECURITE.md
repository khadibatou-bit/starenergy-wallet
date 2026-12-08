# Sécurité : ce qui est en place, ce qui manque, ce qu'il faut faire relire

> **Statut : pas de relecture humaine.** Le code a été écrit avec une IA. La version 2 (paiements, recharges, comptes) a été relue par un **second agent IA** (décembre 2026) qui a trouvé des défauts, tous corrigés (section 3). **La version 3 (messages, blocage par le client, récompenses, stations, signalements) n'a eu aucune relecture indépendante** : elle n'est couverte que par des tests et des sabotages volontaires (section 3, fin). Ce document décrit ce que le code fait réellement et les tests qui le vérifient. Il ne remplace pas la relecture d'un développeur, obligatoire avant tout solde réel (section 6).

## 1. Principe

L'argent est protégé en trois couches.

1. **Journal protégé.** Chaque mouvement est une ligne du journal (`ledger`). Des déclencheurs SQL refusent toute modification ou suppression d'une ligne, y compris par `INSERT OR REPLACE` (option `recursive_triggers`). Le solde du client est une copie de la somme du journal. *Limite : ces déclencheurs protègent contre une erreur ou un bogue de l'application, pas contre une personne qui a accès au fichier de la base ou au compte `root` du serveur : elle peut les supprimer. Le rempart contre cela est organisationnel : sauvegardes quotidiennes copiées hors du serveur, rapprochement avec les relevés Wave et Orange Money, accès `root` limité à une personne de confiance.*
2. **Contrôles dans la base elle-même.** Le solde ne peut pas être négatif (`CHECK`), une clé d'opération ne peut servir qu'une fois (`UNIQUE`), un paiement ne peut être remboursé qu'une fois (index unique), toute écriture d'argent se fait dans une transaction `BEGIN IMMEDIATE`.
3. **Contrôle permanent.** `npm run check` et le tableau de bord vérifient que la somme du journal égale chaque solde, que la chaîne des soldes est continue et que les clés étrangères sont intactes.

## 2. Protections en place

| Risque | Protection | Où | Vérifié par |
|---|---|---|---|
| Double débit / double crédit (réseau, double clic, rejeu) | Clés d'idempotence uniques ; une clé rejouée pour **un autre client, un autre montant ou un autre type d'opération** est refusée (`key_reuse`) ; recharge Wave identifiée par `wave:<id de session>` | `ledger.js`, `topups.js` | `ledger.test.js`, `wave.test.js`, `revue.test.js` |
| Solde négatif, dépassement concurrent | `CHECK(balance >= 0)` + transaction immédiate | `db.js`, `ledger.js` | `ledger.test.js` |
| Modification du journal par l'application | Déclencheurs `UPDATE`/`DELETE`/`REPLACE` qui annulent l'opération (journal d'argent **et** journal d'audit) | `db.js` | `ledger.test.js`, `revue.test.js` |
| Faux webhook Wave | Signature HMAC-SHA256 (tolérance 5 min), ou secret partagé ; sans secret configuré : refus (503) | `providers/wave.js`, `app.js` | `wave.test.js`, `http.test.js` |
| Webhook falsifié ou montant trafiqué | La session est **relue chez Wave** avant de créditer ; montant et devise comparés ; incohérence = recharge en échec + alerte, aucun crédit | `topups.js` | `wave.test.js` |
| Rejeu d'un webhook | Identifiant d'événement dédupliqué ; crédit idempotent | `topups.js` | `wave.test.js` |
| Recharge payée mais webhook perdu | Rattrapage toutes les 30 s (20 recharges par passage, curseur tournant pour qu'aucune ne soit oubliée) ; expiration après 3 jours | `topups.js`, `app.js` | `wave.test.js`, `revue.test.js` |
| Même paiement Wave crédité deux fois (automatique puis « à la main ») | L'identifiant de transaction Wave est mémorisé à l'unicité près ; une déclaration portant la même référence est refusée ou écartée automatiquement ; la confirmation le revérifie | `topups.js`, `db.js` | `revue.test.js` |
| Devinette du code secret | Code client à 6 chiffres (liste de codes faibles refusés), mot de passe du personnel de 10 caractères minimum ; hachage scrypt avec **poivre** du serveur (`PIN_PEPPER`) ; verrouillage de 15 min après 5 échecs **par (numéro, adresse)** et après 50 échecs par heure pour un numéro toutes adresses confondues ; la tentative est **réservée avant** le calcul du hachage (les requêtes simultanées ne contournent pas la limite) ; numéro inconnu et numéro connu reçoivent **exactement les mêmes réponses** | `auth.js`, `app.js` | `auth.test.js`, `revue.test.js` |
| Un inconnu qui enferme le vrai titulaire hors de son compte | Le compteur d'adresse est propre à chaque adresse : les essais d'un inconnu ne bloquent pas le titulaire qui se connecte depuis chez lui | `auth.js` | `revue.test.js` |
| Base volée : retrouver les codes à 6 chiffres hors ligne | Poivre (HMAC) mélangé avant scrypt, gardé dans `.env`, jamais dans la base ni dans les sauvegardes ; démarrage refusé si le poivre change sans procédure | `auth.js` | `revue.test.js` |
| Saturation du serveur par des connexions en rafale | Au plus 4 hachages simultanés, file d'attente de 32 ; au-delà, réponse 503 « serveur occupé » | `auth.js` | `revue.test.js` |
| Vol de session | Jeton aléatoire de 256 bits, seul son empreinte SHA-256 est stockée ; cookie `HttpOnly`, `SameSite=Strict` (+ `Secure` en https) ; 10 sessions maximum par compte ; 7 jours (client) / 12 h (personnel) ; blocage, désactivation ou relance d'accès = sessions détruites | `auth.js`, `app.js` | `auth.test.js`, `http.test.js` |
| Contournement des limites par une adresse IP forgée | `X-Forwarded-For` n'est lu que si `TRUST_PROXY=oui`, et cette option est **refusée au démarrage** si `HOST` n'est pas `127.0.0.1` (le serveur ne doit être joignable que par le proxy) | `config.js`, `util.js` | `revue.test.js` |
| CSRF | En-tête obligatoire `X-Requested-With` sur tout POST, contrôle `Sec-Fetch-Site` / `Origin` | `app.js` | `http.test.js` |
| XSS | Aucune écriture HTML dynamique (`textContent` uniquement) ; politique de sécurité `default-src 'self'`, aucun script ni style en ligne | `public/`, `app.js` | `static.test.js`, tests navigateur sans erreur de politique |
| Injection SQL | Toutes les requêtes sont paramétrées : sur 168 appels, 2 seulement contiennent une interpolation, toutes deux sur des constantes du code (numéro de migration ; choix fixe client/personnel) | `src/` | analyse automatique |
| Accès aux fichiers du serveur | Seul `public/` est servi ; liste blanche de types ; blocage des `..`, des octets nuls et des fichiers cachés | `app.js` | `static.test.js` |
| **Abus de pouvoir de l'administrateur** | L'administrateur **ne bloque pas** les portefeuilles, **ne relance pas** l'accès d'un client, ne voit pas les pages d'argent. Il crée les comptes du personnel avec un **code d'activation à usage unique** (72 h) : la personne choisit elle-même son mot de passe, **le créateur ne le connaît jamais** | `routes.js`, `users.js`, `auth.js` | `revue.test.js`, `http.test.js`, test navigateur |
| Comptes à privilèges créés ou relancés discrètement | Création, activation et relance d'un compte **gérant ou administrateur** : entrée `ALERTE_…` dans le journal d'audit (rouge dans l'écran du journal) | `users.js`, `auth.js` | `revue.test.js` |
| **Un caissier qui fabrique de la monnaie** (faux client + fausse référence + confirmation) | Un caissier ne confirme pas la recharge d'un client dont **il a créé le compte** ; au-delà de 20 000 FCFA par recharge ou 60 000 FCFA confirmés dans la journée, **seul le gérant** confirme ; portefeuille bloqué = confirmation refusée ; une référence de paiement ne sert qu'une fois, **quel que soit l'opérateur** ; 40 comptes clients créés par jour et par personne au plus. L'écran de la caisse affiche la raison quand « Confirmer » est refusé | `topups.js`, `users.js` | `revue.test.js`, `assisted.test.js`, test navigateur |
| Fraude du caissier sur la caisse | Clôture **à l'aveugle** ; remboursement limité à son propre encaissement, 10 min, motif obligatoire, une seule fois ; le tableau de bord du gérant liste les **espèces encaissées et pas encore clôturées**, par caissier | `ledger.js` | `ledger.test.js`, `revue.test.js` |
| Saisie de clôture truquée (`null`, `""`, `0x10`…) | Seul un entier positif ou nul est accepté | `util.js`, `ledger.js` | `revue.test.js` |
| Dérive de la fraude | Plafonds du pilote (solde 100 000, recharge 50 000, 100 000 par jour, paiement 100 000 FCFA) ; code secret redemandé au-delà de 25 000 FCFA | `config.js`, `ledger.js` | `ledger.test.js` |
| Abus des codes de paiement | 10 codes par minute et par client ; 20 approbations par minute et par client | `app.js`, `routes.js` | `revue.test.js` |
| Tables qui grossissent sans fin | Purge toutes les heures : demandes de paiement non abouties (90 j), codes inactifs (7 j), événements de webhook (90 j). **Le journal d'argent et le journal d'audit ne sont jamais purgés** | `ledger.js`, `app.js` | `revue.test.js` |
| Injection de formule dans l'export Excel | Les cellules commençant par `= + - @` sont neutralisées | `util.js` | `ledger.test.js` |
| Fuite par les journaux du serveur | Seuls date, méthode, chemin, statut et durée sont écrits (ni corps de requête, ni numéro, ni adresse IP) | `app.js` | revue de code |
| Dépendances piégées | Le projet n'a **aucune dépendance** externe (Node 22 seul) | `package.json` | n/a |

### Ajouts de la version 3

| Risque | Protection | Où | Vérifié par |
|---|---|---|---|
| Un message qui bloque ou fausse une opération d'argent ; un message pris pour une preuve | L'envoi d'un message est isolé : s'il échoue, l'opération d'argent aboutit quand même. La preuve d'une opération reste le journal. Chacun ne lit que ses messages ; « lu » ne marque pas un message arrivé entre-temps | `notify.js`, `routes.js` | `messages.test.js` |
| Blocage du portefeuille par une autre personne que le titulaire (téléphone prêté ou volé, déjà connecté) | Code secret redemandé, essais comptés par adresse comme à la connexion, 6 appels par 15 minutes au plus ; le client **ne peut pas se débloquer** (seul le gérant le fait) ; l'appareil utilisé reste connecté, les autres sont déconnectés ; codes et demandes de paiement en cours annulés ; trace au journal d'audit | `users.js`, `routes.js` | `messages.test.js`, test navigateur |
| Points créés de toutes pièces ou dépensés deux fois | Points gagnés uniquement par un paiement approuvé (1 par tranche de 1 000 FCFA, jamais sur une recharge) ; échange dans une transaction immédiate, clé d'idempotence, mise à jour gardée par « points ≥ coût » ; nom et coût de la récompense figés dans le bon émis ; remboursement : points repris, **alerte** si déjà dépensés ; **contrôle des comptes** : points du client = points gagnés − coût des bons non annulés | `ledger.js`, `loyalty.js` | `loyalty.test.js`, `ledger.test.js` |
| Bon utilisé deux fois, falsifié, ou transformé en argent | Code de 8 caractères tirés au hasard (alphabet sans caractères ambigus), valable 30 jours, **usage unique** (passage « actif → utilisé » par une seule mise à jour conditionnelle) ; 5 bons actifs au plus par client ; **jamais supprimé, jamais modifié** (déclencheurs : seul l'état peut changer, une seule fois) ; aucune route ne crédite un solde à partir d'un bon ; station et caissier enregistrés à l'usage | `loyalty.js`, `db.js` | `loyalty.test.js` |
| Deviner des codes de bon à la caisse ; lire le code d'un autre | Les mauvais codes sont comptés par membre du personnel (comme pour les codes de paiement), puis la caisse est bloquée un moment ; la vérification n'affiche que « Prénom I. » ; le gérant ne voit que les 4 derniers caractères ; le client ne revoit plus le code d'un bon utilisé, expiré ou annulé ; l'administrateur n'a aucune route de caisse | `routes.js`, `loyalty.js` | `loyalty.test.js` |
| Signalements : lecture par un autre client, texte piégé, inondation, falsification | Chacun ne voit que les siens (même bloqué) ; l'opération citée doit appartenir au client (même réponse si elle n'existe pas) ; texte de 10 à 500 caractères affiché comme du texte, jamais comme du HTML ; 3 signalements en attente au plus, limite d'envoi, doublon rejoué sans doublon ; réponse du gérant ajoutée **une seule fois** puis signalement figé ; jamais supprimé ; **ne touche jamais au solde** | `reports.js`, `db.js` | `reports.test.js` |
| Mauvaise version du code sur une base | Le programme refuse de démarrer sur une base plus récente que lui ; `npm run check` répond « impossible » (code 2) au lieu d'un faux verdict ; la mise à niveau depuis la version 2 conserve tout (test de migration ; jouée aussi une fois sur une base créée par le code de la version 2) | `db.js`, `scripts/integrity.js` | `messages.test.js` |
| Lien « Itinéraire » détourné | Aucune carte intégrée (la politique `default-src 'self'` reste inchangée) ; le lien est fabriqué par l'application à partir de nombres (latitude, longitude) ou du nom et de l'adresse encodés, jamais d'une adresse web saisie ; `rel="noopener noreferrer"` | `public/customer-more.js` | `messages.test.js`, `static.test.js` |

**Vérifications automatiques** : 199 tests (`npm test`, environ 7 secondes) ; 75 vérifications dans un vrai navigateur (`test/e2e/e2e.cjs`) ; une mise à niveau jouée une fois sur une base créée et utilisée par le code de la version 2 (25 contrôles, script hors du projet) ; 118 « sabotages » volontaires du code (on casse une règle d'argent ou de sécurité et on vérifie que les tests le voient) :
- **version 2 : 73 sabotages, 72 vus directement par les tests.** Le 73e (retirer seulement l'index unique des références de recharge assistée) n'est pas visible parce que le contrôle applicatif le double ; retirer les deux ensemble est bien détecté : c'est une double protection voulue.
- **version 3 : 45 sabotages, tous vus**, plus un « témoin » (aucune vraie modification, qui doit rester vert, sinon la méthode est fausse). Deux d'entre eux (retirer le frein de la route de blocage ; ouvrir la caisse aux bons à l'administrateur) **n'étaient pas vus au premier passage** : deux tests ont été ajoutés pour les voir. C'est l'intérêt de la méthode, et c'est aussi la preuve que des tests qui passent ne disent pas tout.

## 3. Relecture automatisée du 8 décembre 2026

Un second agent IA, sans accès à ma démarche, a relu le code et écrit des scripts d'attaque. Il a conclu qu'**aucun acteur anonyme ou simple client ne pouvait créer, doubler, découvrir ou détourner de l'argent** (66 160 requêtes d'essai, aucune erreur serveur, contrôle des comptes toujours propre), mais il a trouvé neuf défauts, surtout du côté des **abus internes**. Tous ont été corrigés et chacun a un test de non-régression (`test/revue.test.js`).

| Réf. | Gravité (selon lui) | Constat | Correction |
|---|---|---|---|
| A1 | Haute | L'administrateur pouvait bloquer des portefeuilles, créer un compte gérant avec un mot de passe qu'il connaissait, prendre sa place, relancer l'accès d'un client et déplacer de l'argent par un « caissier fantôme » | Retrait de ces droits ; comptes du personnel créés par code d'activation à usage unique ; alertes rouges au journal ; relance d'accès du personnel (gérant : caissiers ; administrateur : tout le personnel) |
| A2 | Moyenne | Un seul caissier pouvait créer un client, déclarer une fausse référence et la confirmer : +50 000 FCFA de « monnaie » | Séparation des tâches, plafonds de confirmation, comptes limités par jour, portefeuille bloqué refusé, référence unique tous opérateurs |
| A3 | Moyenne | Le verrouillage trahissait l'existence d'un compte (réponses différentes) et permettait de verrouiller n'importe qui à distance | Compteurs par (numéro, adresse) + plafond par numéro ; réponses identiques ; la relance d'accès efface le verrou |
| A4 | Faible à moyenne | Le contrôle précédait le calcul asynchrone : 80 essais simultanés évaluaient 76 codes au lieu de 5 ; un numéro écrit de deux façons avait deux compteurs | Tentative réservée avant l'attente ; numéro normalisé ; limiteurs sur l'approbation et sur le code de paiement |
| A5 | Faible | Un remboursement pouvait porter le solde au-dessus du plafond (150 000) | Le remboursement n'est pas bloqué (l'argent est dû au client) mais une **alerte** est écrite |
| A6 | Faible | Une clé rejouée avec un autre client renvoyait « déjà fait » sans créditer le bon client | Refus `key_reuse` pour tout changement de client, de montant ou de type |
| A7 | Faible | La clôture de caisse acceptait `null`, `""`, `[]`, `false` (comptés « 0 ») et `0x10` (16) | Validation stricte d'un entier |
| A8 | Faible | Aucun limiteur sur les codes de paiement (1 499 lignes en une minute) ; tables jamais purgées | Limiteur et purge |
| A9 | Faible | Pages « À confirmer » et « Paiements » proposées à l'administrateur alors que le serveur les lui refuse | Retirées de son menu |

Autres points, « plausibles » selon lui, traités : rattrapage Wave qui pouvait être monopolisé par 20 recharges en échec permanent (curseur tournant), même paiement Wave crédité deux fois (identifiant de transaction mémorisé), `X-Forwarded-For` forgeable (`HOST=127.0.0.1` par défaut, option refusée sinon), codes à 6 chiffres retrouvables hors ligne depuis une base volée (poivre), saturation par rafale de connexions (file bornée), `INSERT OR REPLACE` qui réécrivait le journal (corrigé), clôture « à l'aveugle » faible (liste des espèces non clôturées).

**Ce que cette relecture n'a pas couvert** : les vrais serveurs Wave, le comportement du navigateur (couvert depuis par mes tests navigateur, pas par lui), TLS / proxy / systemd, les performances sur de grosses tables, la restauration des sauvegardes. **Les corrections elles-mêmes n'ont pas été relues une seconde fois** par un relecteur indépendant : elles sont couvertes par des tests, ce qui n'est pas la même chose. Le fichier `auth.js` a été réécrit à cette occasion : c'est la première chose à faire relire.

### Version 3 : aucune relecture indépendante

Les ajouts de la version 3 (`loyalty.js`, `reports.js`, `notify.js`, `blockOwnWallet` et `setWalletStatus` dans `users.js`, les routes correspondantes, le contrôle de version du schéma dans `db.js`) ont été écrits **après** la relecture ci-dessus. Ni un second agent ni un humain ne les a relus. Ce qui les couvre : 199 tests, 75 vérifications dans un navigateur, 45 sabotages volontaires, une mise à niveau jouée une fois sur une base créée par le code de la version 2. Ce que cela ne couvre pas : un scénario auquel l'auteur n'a pas pensé, c'est le propre d'un contrôle fait par la même personne.

Ce que les vérifications de la version 3 ont elles-mêmes trouvé (donc des erreurs qui existaient bel et bien) :
- la réponse du gérant à un signalement n'apparaissait pas sur la page déjà ouverte du client (corrigé, vérifié dans un navigateur) ;
- `npm run check` plantait avec une trace illisible sur une base de la version 2 avant mise à niveau (corrigé : message clair et code de sortie 2) ;
- deux sabotages passaient inaperçus (le frein de la route de blocage ; l'accès de l'administrateur à la validation des bons) : deux tests ajoutés.

**Si une relecture de la version 3 est commandée, l'ordre conseillé :** (1) `redeemReward` et `useVoucher` dans `loyalty.js` (échange de points, usage unique d'un bon) ; (2) la formule des points dans `checkIntegrity` (`ledger.js`) et la reprise de points au remboursement ; (3) `blockOwnWallet` et `setWalletStatus` (`users.js`) ; (4) `reports.js` ; (5) `notify.js`.

## 4. Limites connues qui subsistent

- **L'administrateur reste un super-utilisateur de confiance.** Il peut toujours créer un compte gérant et l'activer lui-même avec le code qu'il reçoit : l'application ne peut pas l'empêcher (il détient le code). Elle le **rend visible** (entrée rouge au journal) mais ne l'interdit pas. Contrôle à mettre en place : une personne autre que l'administrateur et le développeur relit **chaque semaine** les entrées « ALERTE » du journal ; le compte administrateur appartient à l'entreprise, pas au développeur.
- **Le gérant confirme sans plafond** les recharges assistées (par conception). Rapprochez chaque jour les recharges confirmées avec les relevés Wave et Orange Money.
- **Le gérant agit sur toutes les stations** (aucun cloisonnement par station). Acceptable pour une station pilote ; à cloisonner avant d'en ajouter d'autres.
- **Verrouillage à distance** : un attaquant qui change d'adresse à chaque essai peut verrouiller un compte 15 minutes (50 échecs par heure). Le gérant (client) ou l'administrateur (personnel) peut le débloquer en relançant l'accès.
- **Plafond de solde dépassable** : les remboursements, les crédits Wave déjà encaissés et les confirmations assistées peuvent dépasser le plafond de 100 000 FCFA (l'argent est dû ou déjà encaissé) ; une **alerte** est écrite à chaque fois.
- **Accès `root` ou au fichier de la base** : peut contourner les déclencheurs (voir section 1).
- **Clôture à l'aveugle** : le caissier connaît ses propres encaissements ; la liste des espèces non clôturées rend l'oubli visible, elle n'empêche pas la triche en elle-même.
- **Poivre** : si le fichier `.env` (qui contient le poivre) et une sauvegarde de la base sont volés ensemble, le bénéfice du poivre disparaît. Gardez-les séparés.
- **Adresses IP partagées** : environ 100 clients derrière la même adresse d'opérateur mobile atteignent la limite de 1 500 requêtes par minute par adresse (l'interface interroge toutes les 4 secondes).
- **Une seule instance** : limiteurs en mémoire et base SQLite ; ne lancez jamais deux copies.
- **Version 3, messages** : ils ne s'affichent que lorsque le client ouvre l'application (pas de SMS, pas de notification sur le téléphone verrouillé). Un client dont le téléphone est volé n'apprend une opération frauduleuse qu'en rouvrant l'application ailleurs ; sa protection est de **bloquer son portefeuille** (code secret demandé) ou de passer en station.
- **Version 3, blocage par le client** : celui qui connaît le code secret peut bloquer le portefeuille (et empêcher le titulaire de payer jusqu'au passage en station). C'est voulu (mieux vaut bloquer trop vite que trop tard) ; le gérant seul débloque, après vérification d'identité.
- **Version 3, bons** : le caissier est la dernière barrière (il ne doit valider un bon que si le client est devant lui). Un bon validé ne peut plus être annulé. Une collusion caissier / client (valider un bon sans remettre la récompense, ou l'inverse) n'est pas empêchée : elle est **visible** (station, caissier et heure sont enregistrés) et se rapproche avec le stock de la boutique.
- **Version 3, points** : un remboursement après dépense des points reprend ce qui reste et écrit une alerte ; la différence est un coût pour l'entreprise, pas un solde négatif.
- **Version 3, signalements** : le texte est libre (10 à 500 caractères). Il peut contenir des données personnelles ; il n'est jamais supprimé (durée de conservation à définir). Un client mal intentionné peut écrire des propos injurieux : le gérant répond, il n'existe pas de modération automatique.

## 5. Ce qui n'est PAS fait

- **Aucune relecture humaine ni test d'intrusion par un expert.** Des études récentes montrent qu'une part importante des extraits de code générés par IA contient une faille connue : le code a été testé et relu par une seconde IA, mais cela ne remplace pas un regard humain.
- **Wave testé contre un simulateur**, pas contre les serveurs de Wave. Les noms de champs et les cas d'erreur réels peuvent différer de la documentation.
- **Orange Money** : pas d'API ; confirmation manuelle par le personnel.
- Pas de double authentification du personnel, pas de SMS (les messages de la version 3 restent dans l'application), pas de notification sur le téléphone verrouillé, pas de liaison à l'appareil du client.
- **Aucune relecture indépendante de la version 3** (voir la fin de la section 3).
- Pas de chiffrement de la base au repos (utilisez le chiffrement de disque de l'hébergeur) ni des sauvegardes (à chiffrer avant envoi hors serveur).
- Pas de protection contre les attaques de saturation (DDoS) au-delà de ce que fournit l'hébergeur.
- Pas de détection de fraude avancée (scores, alertes comportementales).
- Fuseau horaire : le « jour » comptable est le jour UTC, identique à l'heure de Dakar (UTC+0). À revoir si l'application sort du Sénégal.
- Durées de conservation des données personnelles à définir avec la politique de protection des données (la purge technique de la section 2 ne concerne pas les comptes clients ni le journal).

## 6. Liste de contrôle pour le développeur relecteur

Durée estimée : deux à trois journées pour le cœur (environ 3 500 lignes côté serveur, 2 600 côté interface, dont la version 3).

**À relire en premier : `src/auth.js` (réécrit après la relecture automatisée)**
- [ ] `reserveAttempt` : la tentative est comptée **avant** tout `await` ; les deux compteurs (numéro + adresse, numéro seul) ; verrou de 15 minutes ; aucune réponse ne distingue un numéro inconnu.
- [ ] `activate` / `login` / `confirmSecret` : un compte sans code secret ou désactivé ne peut pas se connecter ; l'activation du personnel et celle des clients utilisent des rôles distincts ; le code d'activation est à usage unique et expire.
- [ ] `initAuth` / poivre : le contrôle au démarrage, la mise à niveau d'un ancien hachage sans poivre, et la procédure `--new-pepper` (qui efface **tous** les codes secrets).
- [ ] File d'attente de hachage (`withHashSlot`) : pas de blocage définitif si un hachage échoue.

**Règles d'argent** (`src/ledger.js`, `src/db.js`)
- [ ] Chaque écriture d'argent passe par `postEntry` dans une transaction ; le solde et le journal ne peuvent jamais diverger.
- [ ] `approvePaymentRequest` : états, délai de validité, code secret au-delà du seuil, approbation en double.
- [ ] `refundPayment` : une seule fois, fenêtre du caissier, points repris sans passer sous zéro, alerte au-dessus du plafond.
- [ ] `closeShift` : le « total attendu » n'est jamais renvoyé avant la déclaration ; `openCash` du tableau de bord.
- [ ] Les déclencheurs d'immuabilité ne peuvent pas être contournés par l'application (aucun `DROP TRIGGER`, aucun `PRAGMA writable_schema`) ; `recursive_triggers` actif.

**Recharges** (`src/topups.js`, `src/providers/wave.js`, `src/app.js`)
- [ ] Authentification du webhook avant toute lecture du contenu ; comparaison à temps constant ; taille du corps limitée.
- [ ] `settleInTx` : correspondance session / référence / montant / devise ; `rememberTransaction` ; crédit au-delà du plafond seulement pour de l'argent réellement encaissé, avec alerte.
- [ ] `confirmationRule`, `confirmAssistedTopup`, `declareAssistedTopup` : séparation des tâches, plafonds, portefeuille bloqué, unicité des références entre opérateurs.
- [ ] Les URL de retour et l'URL de lancement Wave ne permettent pas de redirection ouverte (`safeLaunchUrl`).

**Comptes et API** (`src/users.js`, `src/routes.js`, `src/app.js`)
- [ ] Chaque route porte une garde de rôle : l'administrateur n'a aucune route d'argent ni de portefeuille ; aucune référence directe non contrôlée (un client ne lit que ses propres demandes et recharges).
- [ ] `createStaff` : jamais de mot de passe fourni par le créateur (hors ligne de commande) ; `resetStaffAccess` : droits par rôle ; entrées `ALERTE_…`.
- [ ] Prise en compte de `X-Forwarded-For` uniquement derrière un proxy de confiance (`TRUST_PROXY`) ; démarrage refusé si `HOST` n'est pas `127.0.0.1`.
- [ ] Réponses d'erreur : aucune fuite de trace ni de message interne.
- [ ] En-têtes : CSP, `nosniff`, `X-Frame-Options`, `Referrer-Policy`, HSTS en https.

**Version 3 : fidélité, blocage, signalements, messages** (`src/loyalty.js`, `src/reports.js`, `src/notify.js`, `src/users.js`, `src/ledger.js`, `src/db.js`)
- [ ] `redeemReward` : transaction immédiate ; clé d'idempotence liée au client ; mise à jour gardée par « points ≥ coût » ; coût et nom figés dans le bon ; limite de 5 bons actifs ; aucune écriture dans le journal d'argent (un bon n'est pas de l'argent).
- [ ] `useVoucher` / `lookupVoucher` : passage « actif → utilisé » en une seule requête conditionnelle ; aucun bon utilisé deux fois même avec deux requêtes simultanées ; expiration calculée à l'usage ; le caissier doit avoir une station ; la vérification n'expose ni le nom complet ni le code d'un autre.
- [ ] `cancelVoucher` : réservé au gérant, motif obligatoire, points rendus une seule fois, bon utilisé non annulable.
- [ ] `checkIntegrity` : la formule des points (gagnés − bons non annulés) ; `refundPayment` : reprise de points limitée aux points restants, alerte `ALERTE_points_deja_utilises`.
- [ ] `blockOwnWallet` : code secret comparé comme à la connexion, tentative comptée avant le calcul, idempotent (date et auteur conservés), sessions des autres appareils fermées, aucune route pour se débloquer soi-même ; `setWalletStatus` : gérant seulement, jamais un compte du personnel.
- [ ] `createReport` / `answerReport` : l'opération citée appartient au client ; plafond de 3 signalements ; réponse ajoutée une seule fois ; déclencheurs d'immuabilité ; aucune écriture d'argent.
- [ ] `notify` : tout appel d'un chemin d'argent est isolé par un `try/catch` ; `markNotificationsRead` ne marque pas au-delà de ce que l'écran a affiché ; chacun ne lit que ses messages.
- [ ] `SCHEMA_VERSION` et `openDb` : refus d'une base plus récente ; chaque migration dans sa transaction ; `scripts/integrity.js` ne modifie rien et renvoie 2 quand il ne peut pas vérifier.
- [ ] Les déclencheurs `vouchers_frozen`, `vouchers_no_delete`, `reports_frozen`, `reports_no_delete` ; `purgeOld` n'efface ni bons ni signalements.

**Interface** (`public/`)
- [ ] Aucun `innerHTML`, `eval`, `document.write` ; aucune donnée sensible dans `localStorage`.
- [ ] Le service worker ne met jamais en cache `/api` ni `/webhooks`.
- [ ] Version 3 : le lien « Itinéraire » (`mapsUrl`) n'accepte que des nombres ou du texte encodé ; le texte d'un signalement ou d'un message est affiché avec `textContent`.

**Exploitation**
- [ ] Droits des fichiers : `.env` en 600, dossier de la base en 700.
- [ ] Sauvegarde hors serveur testée par une restauration complète ; **le poivre est sauvegardé à part** (voir `docs/DEPLOIEMENT.md`).
- [ ] Alerte branchée sur `npm run check`.

## 7. Gouvernance

- **Comptes** : un compte par personne, jamais partagé. Désactiver (et non supprimer) le compte d'une personne qui part. Le code d'activation se remet **en main propre**, après vérification de l'identité ; personne ne choisit ni ne connaît le mot de passe d'un autre.
- **Administrateur** : doit appartenir à l'entreprise. Le développeur n'a pas besoin de voir les soldes pour assurer la maintenance. Il n'est **pas** la même personne que le gérant.
- **Relecture hebdomadaire** des entrées « ALERTE » du journal (écran *Gestion > Journal et export*) par une personne qui n'est ni l'administrateur ni le développeur.
- **Secrets** : saisis uniquement dans `.env` par la personne responsable ; changés à chaque départ d'une personne qui les a connus. Le poivre (`PIN_PEPPER`) est généré une fois, **ne change jamais**, et se conserve dans le coffre de mots de passe de l'entreprise, séparément des sauvegardes de la base.
- **Accès à la base** : limité à l'administrateur système ; toute intervention manuelle sur les soldes est interdite (le journal est conçu pour la rendre impossible côté application) ; une correction passe par une opération visible (remboursement, recharge confirmée).

## 8. En cas d'incident

| Situation | Que faire |
|---|---|
| Le contrôle des comptes signale une anomalie | Arrêter le service (`systemctl stop star-wallet`), conserver la base telle quelle, prévenir le développeur et la direction, restaurer la dernière sauvegarde saine si nécessaire, rapprocher avec Wave / Orange / caisses. |
| Clé Wave exposée | Section 11 du guide de déploiement. |
| Fraude suspectée d'un membre du personnel | Désactiver son compte, bloquer les portefeuilles concernés, exporter le journal (CSV) et le journal d'audit pour la période. |
| Perte du téléphone d'un client | **Le client peut bloquer lui-même son portefeuille** depuis un autre appareil : il s'y connecte avec son numéro et son code secret, ouvre *Compte*, rubrique « Téléphone perdu ou volé ? », bouton « Bloquer mon portefeuille » (code secret redemandé) ; l'appareil perdu est déconnecté. Sinon, il appelle ou se présente à la station : le gérant bloque le portefeuille. Dans tous les cas, **seul le gérant débloque**, puis génère au besoin un nouveau code d'activation, après vérification d'identité en station. |
| Un bon de fidélité a été validé par erreur, ou la récompense n'a pas été remise | Le gérant annule le bon (*Gestion > Récompenses*, motif obligatoire) si le bon est encore actif ; un bon déjà validé ne s'annule pas : consigner l'incident, remettre la récompense, signaler au gérant de la station. |
| Un client conteste une opération | Il utilise *Compte > Signaler un problème* (opération citée au besoin) ; le gérant répond dans *Gestion > Signalements*. Le signalement ne modifie jamais le solde : une correction passe par un remboursement ou une recharge visibles au journal. |
| Un membre du personnel a oublié son mot de passe ou soupçonne qu'on le connaît | Le gérant (pour un caissier) ou l'administrateur (pour tout le personnel) clique sur **Nouveau code** dans *Gestion > Équipe* ; l'ancien mot de passe et les connexions en cours sont coupés. Si l'administrateur a perdu son accès : `npm run seed -- --reset-access=77XXXXXXX` sur le serveur. |
| Entrée « ALERTE » inattendue (compte gérant ou administrateur créé, accès relancé) | Joindre aussitôt l'administrateur et la direction, désactiver le compte concerné, relire le journal d'audit de la période. |
| Poivre perdu ou exposé | Section 12 du guide de déploiement : `npm run seed -- --new-pepper --confirm=REINITIALISER` efface **tous** les codes secrets ; le personnel se réactive avec de nouveaux codes, le gérant redonne un code à chaque client. |
| Données personnelles exposées | Informer la direction et le délégué à la protection des données ; évaluer l'obligation de notification auprès de la CDP. |
