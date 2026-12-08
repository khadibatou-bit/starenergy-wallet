# Star Energy Wallet

Portefeuille prépayé **à circuit fermé** pour les stations Star Oil : le client recharge son solde (espèces, Wave, Orange Money) puis paie son carburant en station depuis son téléphone. Le solde ne sert qu'aux stations de l'entreprise : pas de transfert entre personnes, pas de retrait.

> **État : prototype de pilote, prêt à être relu et testé, pas prêt pour la production.**
> Lisez la section « Limites » avant de brancher de l'argent réel.

## Ce que fait l'application

| Qui | Ce qu'il fait |
|---|---|
| **Client** (son téléphone) | Voit son solde et ses points, recharge (Wave automatique, Orange Money assisté, espèces à la station), affiche un code de paiement à 8 chiffres, accepte ou refuse la demande de paiement de la caisse, consulte son historique. **Version 3 :** lit ses **messages** dans l'application (recharge reçue, paiement, remboursement, solde bas, blocage) ; **échange ses points** contre un bon à présenter à la caisse ; retrouve les **stations** (adresse, horaires, bouton « Itinéraire ») ; **signale un problème** au gérant et lit sa réponse ; **bloque lui-même son portefeuille** si son téléphone est perdu (code secret demandé). |
| **Caissier** | Crée le compte d'un client, encaisse (saisit le code et le montant, le client valide), recharge en espèces, confirme les recharges Orange Money / Wave assistées **sauf pour un client dont il a créé le compte, au-delà de 20 000 FCFA par recharge ou de 60 000 FCFA par jour**, rembourse son propre encaissement (10 minutes), clôture sa caisse **à l'aveugle** (il compte, l'application compare). **Version 3 :** vérifie un bon de fidélité présenté par le client, remet la récompense, puis le valide (usage unique). |
| **Gérant** | Tout ce que fait le caissier, sans ces limites de confirmation, plus : tableau de bord du jour (bande de caisse, espèces non clôturées), remboursements, blocage et déblocage de portefeuille (**lui seul débloque, même quand c'est le client qui a bloqué**), nouveau code d'activation d'un client (code oublié), création et relance d'accès des caissiers, journal des actions, export CSV. **Version 3 :** répond aux signalements des clients, voit les bons émis (code masqué) et peut annuler un bon (les points sont rendus). |
| **Administrateur** | Consulte les rapports ; crée les stations et les comptes du personnel (code d'activation à usage unique : **il ne connaît jamais le mot de passe des autres**) ; relance l'accès du personnel. Ne confirme aucune recharge, **ne bloque pas de portefeuille, ne relance pas l'accès d'un client**. Création, activation et relance d'un compte gérant ou administrateur sont signalées en rouge dans le journal. **Version 3 :** tient le catalogue des récompenses et renseigne les stations (adresse, horaires, téléphone) ; lit les bons et les signalements sans pouvoir ni répondre ni annuler. |

L'interface est une application web installable (PWA) : sur Android, Chrome propose « Installer l'application » ; sur iPhone, Safari > Partager > « Sur l'écran d'accueil ».

### Les règles de la version 3 en bref

- **Les messages ne prouvent rien et n'arrêtent rien.** La preuve d'une opération, c'est le journal ; si l'envoi d'un message échoue, l'opération d'argent est tout de même menée à bien. « Solde bas » n'est envoyé que lorsqu'un paiement fait passer le solde sous le seuil (2 000 FCFA par défaut, `LOW_BALANCE_THRESHOLD=0` pour le désactiver). Les messages sont gardés 90 jours.
- **Les points viennent des paiements, jamais des recharges** : 1 point par tranche de 1 000 FCFA payée (réglable, `POINTS_PER_1000`). Un remboursement reprend les points ; s'ils ont déjà été dépensés, une alerte est écrite au journal.
- **Un bon n'est jamais de l'argent** : il ne crédite aucun solde. Code de 8 caractères (`XXXX-XXXX`), valable 30 jours, utilisable **une seule fois** à la caisse, 5 bons actifs au plus par client. Un bon expiré ne rend pas les points ; le gérant peut l'annuler par geste commercial et les rendre.
- **Blocage par le client** : le code secret est redemandé ; l'appareil utilisé reste connecté, les autres sont déconnectés ; seul le gérant débloque, après vérification d'identité en station. Un client bloqué peut quand même signaler un problème.
- **Un signalement ne touche jamais au solde.** Trois signalements ouverts au plus par client ; la réponse du gérant s'ajoute une seule fois puis ne change plus ; ni les signalements ni les bons ne sont supprimés.
- **Pas de carte intégrée** (la politique de sécurité de l'application l'interdit) : « Itinéraire » ouvre l'application de cartes du téléphone.
- **Pas de SMS** : l'envoi est décrit dans `docs/DEPLOIEMENT.md` mais n'est pas programmé.

## Aperçu (données de démonstration)

| Client : solde | Client : code de paiement | Client : demande de la caisse | Client : recharger |
|---|---|---|---|
| <img src="docs/captures/client-accueil.png" width="190" alt="Accueil du client : solde affiché comme sur une pompe"> | <img src="docs/captures/client-code-de-paiement.png" width="190" alt="Code de paiement à 8 chiffres"> | <img src="docs/captures/client-demande-de-paiement.png" width="190" alt="Demande de paiement à accepter"> | <img src="docs/captures/client-recharger.png" width="190" alt="Choix du moyen de recharge"> |

| Caisse : menu | Caisse : attente du client | Caisse : recharges à confirmer |
|---|---|---|
| <img src="docs/captures/caisse-accueil.png" width="190" alt="Menu du caissier"> | <img src="docs/captures/caisse-attente-du-client.png" width="190" alt="Attente de la réponse du client"> | <img src="docs/captures/caisse-recharges-a-confirmer.png" width="190" alt="Recharges Wave et Orange Money à confirmer"> |

Gérant, tableau de bord du jour (bande de caisse) :

<img src="docs/captures/gerant-tableau-de-bord.png" width="640" alt="Tableau de bord du gérant">

Version 3 : fidélité, messages, stations, blocage, signalements.

| Client : récompenses | Client : bon à présenter | Caisse : vérifier un bon | Client : messages |
|---|---|---|---|
| <img src="docs/captures/client-recompenses.png" width="190" alt="Les points du client et les récompenses à échanger"> | <img src="docs/captures/client-bon-de-fidelite.png" width="190" alt="Bon de fidélité avec son code et sa date limite"> | <img src="docs/captures/caisse-verification-bon.png" width="190" alt="Le caissier vérifie le bon puis le valide"> | <img src="docs/captures/client-messages.png" width="190" alt="Messages reçus dans l'application"> |

| Client : stations | Client : portefeuille bloqué |
|---|---|
| <img src="docs/captures/client-stations.png" width="190" alt="Liste des stations avec le bouton Itinéraire"> | <img src="docs/captures/client-portefeuille-bloque.png" width="190" alt="Portefeuille bloqué par le client lui-même"> |

Gérant, signalements des clients et récompenses :

<img src="docs/captures/gerant-signalements.png" width="640" alt="Signalements des clients à traiter">

<img src="docs/captures/gerant-recompenses.png" width="640" alt="Catalogue des récompenses et bons émis, code masqué">

## L'essayer en 2 minutes (données fictives)

Il faut Node.js 22.13 ou plus (`node --version`). Aucune installation de paquet n'est nécessaire : le projet n'a **aucune dépendance**.

```bash
DB_PATH=./data/demo.db npm run seed -- --demo   # crée une station, 3 comptes du personnel et 3 clients de démonstration
DB_PATH=./data/demo.db npm start                 # puis ouvrez http://localhost:3000
```

Le script affiche les mots de passe de démonstration une seule fois. Les clients de démonstration ont le code secret `482915`. Le mode démo refuse de s'exécuter si `PUBLIC_URL` est en https ou si la base contient déjà des données. (Dans l'application, l'essai se fait avec le gérant : la caissière de démonstration ne peut pas confirmer la recharge d'un client qu'elle a créé.)

## Commandes

| Commande | Effet |
|---|---|
| `npm start` | Démarre le serveur (lit `.env` s'il existe). |
| `npm test` | 199 tests automatiques (règles d'argent, sécurité, Wave, fidélité, messages, signalements, mise à niveau de la base, interface servie). Aucune installation requise. |
| `npm run seed -- --admin-phone=77XXXXXXX --admin-name="Prénom Nom" --station-code=DK1 --station-name="Station Dakar 1"` | Crée le premier compte administrateur (et la station). Affiche **un code d'activation** (72 h, un seul usage) : l'administrateur choisit lui-même son mot de passe dans l'application. |
| `npm run seed -- --reset-access=77XXXXXXX` | Secours : nouveau code d'activation pour un membre du personnel qui a perdu son accès. |
| `npm run seed -- --new-pepper --confirm=REINITIALISER` | Secours : le poivre `PIN_PEPPER` est perdu ou exposé. **Efface tous les codes secrets** (voir `docs/DEPLOIEMENT.md`, section 12). |
| `npm run backup` | Sauvegarde cohérente et vérifiée de la base, avec rotation. |
| `npm run check` | Contrôle des comptes : la somme du journal doit égaler chaque solde (et les points chaque total de points). Lecture seule. Code de sortie **0** = tout est cohérent, **1** = anomalie, **2** = contrôle impossible (base absente, ou base d'un schéma qui ne correspond pas à ce programme : sauvegardez, démarrez le serveur une fois, relancez). |

Test de bout en bout dans un navigateur : `test/e2e/e2e.cjs` (75 vérifications ; nécessite Playwright, voir l'en-tête du fichier).

**Vous avez déjà la version 2 ?** Faites une sauvegarde (`npm run backup`), remplacez le code, démarrez le serveur : la base est mise à niveau toute seule, sans rien perdre (vérifié par un test de migration dans `npm test`, et une fois à la main sur une base créée et utilisée par le vrai code de la version 2). **Ne relancez jamais le code de la version 2 sur la base mise à niveau** : il ne s'en rend pas compte. Pour revenir en arrière, restaurez la sauvegarde faite avant. À partir de la version 3, le programme refuse de démarrer sur une base plus récente que lui. Détail dans `docs/DEPLOIEMENT.md`, section 9.

## Organisation du code

```
server.js            point d'entrée (configuration, base, serveur, tâches de fond)
src/config.js        variables d'environnement et plafonds
src/db.js            schéma SQLite, journal protégé (déclencheurs), transactions
src/ledger.js        règles d'argent : solde, journal, paiements, remboursements, clôture
src/topups.js        recharges Wave (API + webhook), recharges assistées Orange / Wave
src/auth.js          codes secrets (poivre + scrypt), mots de passe, sessions, verrouillage, activation
src/users.js         clients, personnel, stations, blocage du portefeuille
src/loyalty.js       fidélité : catalogue, échange de points, bons, validation à la caisse
src/reports.js       signalements des clients et réponses du gérant
src/notify.js        messages dans l'application
src/routes.js        toutes les routes de l'API et leurs droits
src/app.js           serveur HTTP, en-têtes de sécurité, fichiers statiques, webhook
src/providers/       Wave (vérifié sur la documentation officielle), Orange (mode assisté)
public/              interface (JavaScript sans framework, sans innerHTML)
scripts/             seed, backup, integrity
test/                tests automatiques
docs/                déploiement, sécurité, plan de test, fiches pratiques
```

## Limites : ce qu'il faut savoir avant de continuer

1. **Aucune relecture humaine.** Le code a été écrit avec une IA. La **version 2** (paiements, recharges, comptes) a été relue par un **second agent IA** qui a trouvé neuf défauts (surtout des abus internes : pouvoirs de l'administrateur, recharges assistées, verrouillage) ; tous sont corrigés. **La version 3 (messages, blocage par le client, récompenses, stations, signalements) n'a eu aucune relecture indépendante** : elle est couverte par des tests et par des « sabotages » volontaires, ce qui n'est pas la même chose. En tout : 199 tests automatiques, 75 vérifications dans un vrai navigateur, une mise à niveau jouée une fois sur une base créée et utilisée par le code de la version 2 (25 contrôles, script hors du projet), et 118 « sabotages » volontaires du code (on casse une règle et on vérifie que les tests le voient) : 73 sur la version 2, dont 72 vus directement, et 45 sur la version 3, tous vus. **Les corrections n'ont pas été relues une seconde fois**, et aucun humain compétent n'a relu le code. Un développeur doit relire le cœur (`auth.js` en premier, puis `ledger.js`, `topups.js`, `users.js`, `app.js`, et pour la version 3 `loyalty.js`, `reports.js`, `notify.js`) **avant tout solde réel**. La liste de contrôle et le détail de la relecture sont dans `docs/SECURITE.md`.
2. **Wave : testé contre un simulateur, pas contre les serveurs de Wave.** L'intégration suit la documentation officielle (création de session, signature des webhooks, relecture de la session), mais aucun appel réel n'a été fait. Les premiers essais doivent se faire avec de très petits montants.
3. **Orange Money : mode assisté uniquement.** Le client paie le code marchand puis déclare la référence reçue par SMS ; un membre du personnel vérifie et confirme. Aucune API Orange n'est branchée (aucune spécification technique officielle n'a pu être vérifiée). Le « code marchand » seul ne suffit pas pour automatiser : il faut des accès API fournis par Orange.
4. **Plafonds du pilote** : solde maximal 100 000 FCFA, recharge maximale 50 000 FCFA, 100 000 FCFA par jour. Ils limitent les dégâts d'une éventuelle faille. Ne les relevez qu'après relecture.
5. **Pas prêt pour les magasins d'applications.** C'est une PWA. Publier sur Google Play / App Store demande des comptes développeur (organisation pour une application financière), un habillage natif et des revues de conformité.
6. **Un seul serveur.** Base SQLite dans un fichier, limiteurs de débit en mémoire : ne lancez **qu'une seule instance**. Prévoyez la sauvegarde hors du serveur (voir `docs/DEPLOIEMENT.md`).
   **Le poivre `PIN_PEPPER`** (obligatoire en https) protège les codes secrets contre une base volée : il ne se change jamais et se garde **à part** des sauvegardes. Le perdre oblige à remettre tous les accès à zéro.
   **`HOST=127.0.0.1`** par défaut : le serveur n'est joignable que par le proxy HTTPS ; `TRUST_PROXY=oui` est refusé autrement.
7. **Pas de SMS, pas de notification sur le téléphone verrouillé, pas de mode hors connexion, pas de double authentification du personnel.** Les messages (version 3) ne s'affichent que lorsque le client ouvre l'application : un client qui perd son téléphone n'est pas prévenu d'une opération faite par un tiers tant qu'il n'a pas rouvert l'application ailleurs.
8. **Secrets** : les clés Wave ne vont que dans les variables d'environnement du serveur, saisies par la personne responsable. Ne les collez jamais dans une discussion, y compris avec une IA.
9. **HTTPS obligatoire** pour le webhook Wave et pour toute utilisation avec de l'argent réel.
10. **Limites de confiance qui subsistent** (détail dans `docs/SECURITE.md`, partie 4) : l'administrateur reste un super-utilisateur de confiance (il peut créer un compte gérant et l'activer lui-même : c'est **tracé en rouge, pas empêché**) ; le gérant confirme sans plafond et agit sur toutes les stations ; l'accès `root` au serveur peut contourner les protections du journal. Les contrôles sont organisationnels : rapprochement quotidien avec Wave et Orange Money, relecture hebdomadaire des lignes « ALERTE », sauvegardes hors du serveur.
11. **Codes marchands.** Les codes marchands Wave et Orange Money ne servent qu'au mode assisté (ils s'affichent au client, qui paie puis déclare la référence). Ils ne permettent pas d'automatiser : Wave exige une clé d'API et un secret de webhook, et aucune API Orange n'est branchée. Le NINEA n'est pas utilisé par l'application.

## Points juridiques et contractuels à traiter (hors code)

- **Qualification** : confirmer par écrit que l'usage strictement limité aux stations du groupe reste hors du champ de l'émission de monnaie électronique (instrument à usage limité) et que les recharges passent uniquement par des prestataires agréés (Wave, Orange Money).
- **Données personnelles** : le traitement (noms, téléphones, historique) relève de la loi sénégalaise n° 2008-12 ; vérifier les formalités auprès de la Commission de protection des données personnelles (CDP) avant l'ouverture. **Durées de conservation à fixer** : les messages sont purgés après 90 jours, mais les signalements (texte libre écrit par le client), les bons, le journal d'argent et le journal d'audit ne sont jamais purgés.
- **Conditions d'utilisation** du portefeuille : durée de validité du solde, remboursement du solde restant, litiges, blocage (y compris le blocage par le client lui-même), responsabilité en cas de perte du téléphone.
- **Fidélité** : le barème (1 point par 1 000 FCFA payés), la durée des bons (30 jours), le catalogue et le sort des points non utilisés relèvent de la politique commerciale de l'entreprise ; à écrire dans les conditions d'utilisation (les points ne sont ni de l'argent ni remboursables) et à traiter en comptabilité (coût des récompenses remises). Aucun point n'est attribué sur les recharges, seulement sur les achats en station : c'est un choix de conception, à faire valider par le conseil juridique de l'entreprise.
- **Comptabilité** : les soldes clients sont une dette de l'entreprise (carburant à livrer) ; le tableau de bord « Solde total des clients » donne le montant à rapprocher chaque jour.
- **Recoupement avec le contrat CYNOD / Sensoft** (exclusivité éventuelle, durée d'engagement) et **déclaration de la double casquette** stagiaire / prestataire à la direction.
- **Contrat de prestation et de licence** entre l'auteur et l'entreprise (propriété du code, maintenance, responsabilité, confidentialité).

## Documents

- `docs/DEPLOIEMENT.md` : mise en ligne pas à pas (serveur, HTTPS, Wave, sauvegardes, restauration).
- `docs/SECURITE.md` : protections en place, limites connues, liste de contrôle pour le développeur relecteur.
- `docs/PLAN_DE_TEST.md` : recette avant l'ouverture et suivi du pilote de 8 semaines.
- `docs/FICHES_PRATIQUES.md` : fiches d'une page pour le caissier, le gérant et le client.
