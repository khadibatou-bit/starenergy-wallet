# Mise en ligne pas à pas

Ce guide est écrit pour la personne qui met l'application en ligne (vous, ou le service informatique de l'entreprise). Prévoyez une demi-journée, test compris. Les commandes sont pour un serveur Ubuntu 24.04.

> **Avant de brancher de l'argent réel** : le code doit avoir été relu par un développeur (`docs/SECURITE.md`), et les plafonds du pilote doivent rester en place.

## 0. Ce qu'il faut réunir

| Élément | Remarque |
|---|---|
| Un petit serveur (VPS) Ubuntu 24.04 | 1 processeur et 1 Go de mémoire suffisent pour le pilote. Quelques euros par mois chez un hébergeur européen. |
| Un nom de domaine ou sous-domaine | Par exemple `wallet.votre-domaine.sn`, avec un enregistrement DNS « A » vers l'adresse du serveur. |
| Wave : clé API et secret de webhook | À demander à Wave pour votre compte marchand (API Checkout). Voir l'étape 8. |
| Codes marchands Wave et Orange Money | Servent **uniquement au mode assisté** : l'application les affiche au client, qui paie puis déclare la référence reçue par SMS ; un membre du personnel confirme. Ce ne sont **pas** des clés d'API : seuls, ils n'automatisent rien. Orange Money n'a pas d'API branchée dans cette version. |
| NINEA et autres documents de l'entreprise | L'application ne les utilise pas ; ils servent aux démarches auprès de Wave et d'Orange (à confirmer avec eux). |
| Un développeur relecteur | Voir `docs/SECURITE.md`. **À faire avant tout solde réel.** |

**Secrets.** Les clés Wave et le poivre des codes secrets ne se saisissent que dans le fichier `.env` du serveur, par la personne responsable. Ne les envoyez ni par e-mail, ni dans une discussion (y compris avec une IA), ni dans un dépôt de code.

## 1. Préparer le serveur

```bash
sudo apt update && sudo apt upgrade -y

# Pare-feu : SSH, HTTP, HTTPS seulement
sudo ufw allow 22/tcp && sudo ufw allow 80/tcp && sudo ufw allow 443/tcp && sudo ufw enable

# Heure exacte (indispensable : Wave refuse une signature si l'heure dérive de plus de 5 minutes)
timedatectl   # doit afficher « System clock synchronized: yes »

# Node.js 22 (ou la méthode indiquée sur nodejs.org)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
node --version    # v22.13 ou plus
```

Connectez-vous au serveur par **clé SSH** et désactivez la connexion SSH par mot de passe.

## 2. Installer l'application

```bash
sudo useradd --system --create-home --home-dir /opt/star-wallet --shell /usr/sbin/nologin starwallet
sudo mkdir -p /var/lib/star-wallet && sudo chown starwallet:starwallet /var/lib/star-wallet && sudo chmod 700 /var/lib/star-wallet
```

Copiez le contenu du projet dans `/opt/star-wallet` (par `scp`, `rsync` ou en décompressant le zip), puis :

```bash
sudo chown -R starwallet:starwallet /opt/star-wallet
cd /opt/star-wallet
sudo -u starwallet npm test        # 137 tests, aucun paquet à installer : tout doit passer
```

## 3. Configurer

```bash
cd /opt/star-wallet
sudo -u starwallet cp .env.example .env
sudo -u starwallet nano .env       # remplissez PUBLIC_URL, DB_PATH, WAVE_*, OM_MERCHANT_CODE…
sudo chmod 600 /opt/star-wallet/.env
```

Points d'attention :

- `PUBLIC_URL` en **https**, `DB_PATH=/var/lib/star-wallet/wallet.db`. Laissez les plafonds du pilote.
- `HOST=127.0.0.1` (valeur par défaut) : le serveur n'est joignable que depuis la machine, le proxy HTTPS (Caddy) est la seule porte d'entrée. `TRUST_PROXY=oui` n'est accepté **que** dans ce cas : si `HOST` est autre chose, le serveur refuse de démarrer, car n'importe qui pourrait alors falsifier son adresse IP et contourner les limites par adresse.
- **`PIN_PEPPER`** (obligatoire dès que `PUBLIC_URL` est en https) : un secret propre au serveur, mélangé aux codes secrets avant leur hachage. Générez-le **une seule fois** :

  ```bash
  openssl rand -hex 32        # 64 caractères ; copiez la valeur dans .env : PIN_PEPPER=...
  ```

  Conservez une copie dans le coffre de mots de passe de l'entreprise, **séparée des sauvegardes de la base** (un voleur qui aurait les deux pourrait retrouver les codes à 6 chiffres). **Ne le changez jamais** : le serveur refuse de démarrer si le poivre a changé depuis l'installation, car plus aucun code ne serait reconnu. S'il est définitivement perdu, voir la section 12.
- Les seuils des recharges « assistées » (`ASSISTED_CASHIER_MAX` 20 000, `ASSISTED_CASHIER_DAILY` 60 000 FCFA, `CUSTOMER_CREATE_DAILY` 40) sont réglés pour un pilote d'une station ; voir `.env.example`.
- **Fidélité et messages (version 3)** : `POINTS_PER_1000` (points gagnés par 1 000 FCFA payés, 1 par défaut), `VOUCHER_VALID_DAYS` (validité d'un bon, 30 jours), `VOUCHER_MAX_ACTIVE` (bons non utilisés par client, 5), `LOW_BALANCE_THRESHOLD` (message « Solde bas », 2 000 FCFA ; 0 pour le désactiver). Les valeurs par défaut conviennent au pilote. **Fixez `POINTS_PER_1000` et le catalogue avant l'ouverture et ne les changez pas en cours de route** sans prévenir les clients : un point déjà gagné garde sa valeur, mais un nouveau barème change ce que « 30 points » représente en achats.

## 4. Créer le premier compte administrateur

```bash
cd /opt/star-wallet
sudo -u starwallet npm run seed -- --admin-phone=77XXXXXXX --admin-name="Prénom Nom" --station-code=DK1 --station-name="Station Dakar 1"
```

Le script affiche **un code d'activation** à 8 chiffres (valable 72 heures, un seul usage), pas un mot de passe : même vous ne connaîtrez pas le mot de passe de l'administrateur. Remettez le code à l'administrateur ; une fois l'application lancée, il ouvre l'onglet « Personnel », choisit « Activer mon compte », saisit son numéro et le code, puis **choisit lui-même son mot de passe**. Il crée ensuite le gérant et les caissiers depuis *Gestion > Équipe* : chacun reçoit de la même façon son propre code d'activation, à lui remettre en main propre.

Si le code expire ou est perdu : `sudo -u starwallet npm run seed -- --reset-access=77XXXXXXX` en génère un nouveau.

> Bonne pratique : le compte administrateur doit appartenir à **l'entreprise** (par exemple le responsable informatique ou un représentant de la direction), pas à la personne qui a développé l'application. Le développeur n'a pas besoin d'un accès aux soldes clients pour la maintenance.

## 5. Lancer l'application comme un service

Fichier `/etc/systemd/system/star-wallet.service` :

```ini
[Unit]
Description=Star Energy Wallet
After=network.target

[Service]
Type=simple
User=starwallet
Group=starwallet
WorkingDirectory=/opt/star-wallet
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning server.js
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/star-wallet

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now star-wallet
sudo systemctl status star-wallet      # « active (running) »
journalctl -u star-wallet -f           # journal en direct
```

**Une seule instance.** La base est un fichier SQLite et les limiteurs de débit sont en mémoire : ne lancez jamais deux copies de l'application sur la même base.

## 6. HTTPS avec Caddy

Installez Caddy en suivant `caddyserver.com/docs/install`, puis `/etc/caddy/Caddyfile` :

```
wallet.votre-domaine.sn {
	encode gzip
	reverse_proxy 127.0.0.1:3000
}
```

```bash
sudo systemctl reload caddy
curl -s https://wallet.votre-domaine.sn/api/health      # {"ok":true}
```

Caddy obtient et renouvelle seul le certificat HTTPS.

## 7. Sauvegardes et contrôle des comptes

Fichier `/etc/cron.d/star-wallet` :

```
# Sauvegarde toutes les 6 heures ; contrôle des comptes toutes les 30 minutes
0 */6 * * *   starwallet  cd /opt/star-wallet && /usr/bin/node --disable-warning=ExperimentalWarning scripts/backup.js >> /var/log/star-wallet-cron.log 2>&1
*/30 * * * *  starwallet  cd /opt/star-wallet && /usr/bin/node --disable-warning=ExperimentalWarning scripts/integrity.js >> /var/log/star-wallet-cron.log 2>&1
```

```bash
sudo touch /var/log/star-wallet-cron.log && sudo chown starwallet /var/log/star-wallet-cron.log
```

- Les sauvegardes sont dans `/var/lib/star-wallet/backups` (les 30 dernières). **Copiez-les hors du serveur** au moins chaque jour (autre serveur, stockage de l'entreprise) : une sauvegarde sur le même disque ne protège pas d'une panne du serveur. Elles contiennent des données personnelles : accès restreint, chiffrement si elles quittent le serveur. **Ne copiez pas le fichier `.env` avec elles** : il contient le poivre ; sa copie de secours va dans le coffre de mots de passe.
- Chaque jour, rapprochez les recharges confirmées avec les relevés Wave et Orange Money : c'est votre contrôle contre une fraude interne ou contre un accès direct à la base (que les protections du journal ne peuvent pas empêcher). Chaque semaine, faites relire les lignes « ALERTE » du journal par une personne qui n'est ni l'administrateur ni le développeur.
- `integrity.js` sort en erreur (code 1) si la somme du journal ne correspond plus aux soldes, ou si les points d'un portefeuille ne correspondent plus aux points gagnés moins les bons émis. **Branchez ce signal sur une alerte** (e-mail, messagerie de l'équipe) : une anomalie doit être traitée le jour même. Le tableau de bord du gérant affiche aussi ce contrôle en haut de page. Le code de sortie **2** n'est pas une anomalie : il signifie « contrôle impossible » (base introuvable, ou base pas encore mise à jour après une nouvelle version, voir section 9). Surveillez-le à part si votre alerte ne distingue que « 0 » de « autre chose ».
- **Données conservées** : le nettoyage automatique (toutes les heures) efface les messages de plus de 90 jours, les demandes de paiement non abouties (90 jours), les codes de paiement inactifs (7 jours) et les événements Wave (90 jours). Il **n'efface jamais** le journal d'argent, le journal d'audit, les bons de fidélité ni les signalements des clients : ce sont des traces. Leur durée de conservation légale (et le droit d'un client à faire effacer ses données) est à fixer avec la politique de protection des données avant l'ouverture.
- Surveillance de disponibilité : un service gratuit de supervision qui interroge `https://wallet.votre-domaine.sn/api/health` toutes les 5 minutes et vous prévient par e-mail.

## 8. Brancher Wave

1. Dans l'espace Wave Business, demandez ou activez l'**API Checkout** et créez une clé API. Si l'option n'apparaît pas, adressez-vous à votre interlocuteur Wave.
2. Déclarez l'adresse de webhook : `https://wallet.votre-domaine.sn/webhooks/wave`.
3. Wave vous fournit soit un **secret de signature** (`WAVE_WEBHOOK_SECRET`, recommandé), soit un **secret partagé** (`WAVE_WEBHOOK_BEARER`).
4. Écrivez les valeurs dans `/opt/star-wallet/.env`, puis `sudo systemctl restart star-wallet`.
5. Sans secret de webhook, l'application **refuse** les webhooks (réponse 503) ; le rattrapage automatique (relecture des recharges en attente toutes les 30 secondes) continue de fonctionner.

Vérifiez auprès de Wave s'ils proposent un environnement de test ; sinon, testez avec de **très petits montants réels** (voir `docs/PLAN_DE_TEST.md`, partie B).

## 9. Mettre à jour l'application

```bash
cd /opt/star-wallet
sudo -u starwallet npm run backup                 # toujours sauvegarder avant
# copiez les nouveaux fichiers (sans écraser .env ni la base)
sudo -u starwallet npm test
sudo systemctl restart star-wallet
sudo -u starwallet npm run check
```

Les évolutions du schéma de base sont appliquées automatiquement au premier démarrage du nouveau code (la version 3 ajoute des tables : messages, récompenses, bons, signalements ; elle ne modifie ni ne supprime aucune donnée existante, c'est vérifié par un test de mise à jour depuis la version 2).

- **Sauvegardez toujours avant** : la mise à jour du schéma ne se défait pas toute seule. En cas de problème, restaurez la sauvegarde (section 10) **avec l'ancienne version du code**.
- **Ne revenez jamais au code de la version 2 sur une base déjà mise à jour.** La version 2 ne sait pas qu'une base peut être plus récente qu'elle : elle démarre quand même, ignore les bons et les signalements, et ses contrôles ne connaissent pas les bons (de fausses anomalies sont possibles). Pour revenir en arrière, **restaurez la sauvegarde faite avant la mise à jour** (section 10), avec l'ancien code. À partir de la version 3, c'est le programme lui-même qui refuse de démarrer sur une base plus récente que lui (message « La base de données est au schéma …, plus récent que ce programme »).
- Entre la copie des nouveaux fichiers et le premier démarrage, `npm run check` répond « la base est au schéma 2 et ce programme attend le schéma 3 » avec le code de sortie 2 : c'est normal, redémarrez le service puis relancez le contrôle. Il doit alors afficher « Tout est cohérent ».
- Après la mise à jour, l'administrateur crée le **catalogue de récompenses** (*Gestion > Récompenses*) : sans catalogue, les clients voient « Les récompenses seront bientôt disponibles » et leurs points s'accumulent quand même. Renseignez aussi l'adresse, les horaires et le téléphone de chaque station (*Gestion > Équipe*) pour la liste « Nos stations ».

## 10. Restaurer une sauvegarde

```bash
sudo systemctl stop star-wallet
sudo -u starwallet cp /var/lib/star-wallet/backups/wallet-AAAAMMJJTHHMMSSZ.db /var/lib/star-wallet/wallet.db
sudo rm -f /var/lib/star-wallet/wallet.db-wal /var/lib/star-wallet/wallet.db-shm
cd /opt/star-wallet && sudo -u starwallet npm run check
sudo systemctl start star-wallet
```

La restauration suppose le **même `.env`** (donc le même `PIN_PEPPER`) : la base seule ne suffit pas à reconnaître les codes secrets. Une restauration fait perdre les opérations postérieures à la sauvegarde. Comparez ensuite la période concernée avec les relevés Wave et Orange Money, et corrigez à la main les écarts (recharge payée mais absente, etc.), avec trace écrite.

## 11. Si une clé a pu être exposée

Révoquez-la dans l'espace Wave, créez-en une nouvelle, remplacez-la dans `.env`, redémarrez le service, puis relisez le journal Wave de la période concernée. Pour le personnel concerné, générez un nouveau code d'activation (*Gestion > Équipe > Nouveau code*) : l'ancien mot de passe est coupé.

## 12. Si le poivre (`PIN_PEPPER`) est perdu ou exposé

Sans le bon poivre, plus aucun code secret ne peut être vérifié, et le serveur refuse de démarrer (message « PIN_PEPPER n'est plus celui utilisé à l'installation »). D'abord, **cherchez l'ancienne valeur** (coffre de mots de passe, copie du `.env`) : la remettre suffit. Si elle est définitivement perdue, ou si elle a fuité :

```bash
sudo systemctl stop star-wallet
# 1. mettez le NOUVEAU poivre dans .env (openssl rand -hex 32)
sudo -u starwallet npm run backup
sudo -u starwallet npm run seed -- --new-pepper --confirm=REINITIALISER
sudo systemctl start star-wallet
```

La commande **efface tous les codes secrets** (clients et personnel) et ferme toutes les sessions. Elle affiche un nouveau code d'activation pour chaque membre du personnel actif (à remettre en main propre ; chacun choisit un nouveau mot de passe). Pour les clients, le gérant génère un code par client depuis *Gestion > Clients > Code oublié*, à mesure qu'ils se présentent en station. Les soldes et le journal ne sont pas touchés. L'opération est inscrite dans le journal d'audit en rouge.
