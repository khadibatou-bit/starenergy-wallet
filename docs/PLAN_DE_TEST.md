# Plan de test : recette avant l'ouverture, puis suivi du pilote

Trois temps : **A.** la recette sur une copie de démonstration, **B.** les essais avec de l'argent réel en très petits montants, **C.** le pilote de 8 semaines sur une station. Rien ne passe à l'étape suivante tant que la précédente n'est pas entièrement cochée.

## A. Recette sur base de démonstration (aucun argent réel)

Environnement : `npm run seed -- --demo` sur une base vide, `PUBLIC_URL` en http local. Deux téléphones (ou deux navigateurs) : un client, un caissier ; un ordinateur pour le gérant.

Les scénarios 1, 2, 3, 9, 10, 12, 16, 17 et 21 à 28 (et une partie des 5, 8, 11 et 18) sont rejoués automatiquement dans un navigateur par `test/e2e/e2e.cjs` (75 vérifications) ; les règles des 4, 6, 7, 8, 14, 18, 19, 20 et 21 à 29 sont couvertes par `npm test` (199 tests). À refaire **tous à la main** au moins une fois, sur de vrais téléphones, car c'est l'usage réel qui compte. Les scénarios 21 à 29 concernent la version 3 (le 29 ne vaut que si vous avez déjà une base de la version 2).

| # | Scénario | Résultat attendu | OK |
|---|---|---|---|
| 1 | Le caissier crée un client ; le client active son compte avec un code secret | Un code simple (123456) est refusé ; le client arrive sur son solde à 0 | ☐ |
| 2 | Recharge en espèces de 10 000 FCFA | Solde client mis à jour tout seul en quelques secondes | ☐ |
| 3 | Paiement : le client affiche son code, le caissier saisit code + montant | La demande apparaît sur le téléphone du client sans action ; après « Payer », le caissier voit « Paiement reçu » | ☐ |
| 4 | Paiement de plus de 25 000 FCFA | Le code secret du client est redemandé | ☐ |
| 5 | Le client refuse, ou laisse expirer la demande | Rien n'est débité ; la caisse le voit | ☐ |
| 6 | Le caissier annule sa demande avant la réponse du client | Rien n'est débité | ☐ |
| 7 | Même code de paiement utilisé deux fois | Refusé la deuxième fois | ☐ |
| 8 | Remboursement d'un paiement (caissier, puis gérant) | Solde et points rétablis ; un second remboursement est refusé ; motif obligatoire | ☐ |
| 9 | Recharge Orange Money assistée : le client déclare, **un autre membre du personnel que celui qui a créé son compte** confirme | Solde crédité après confirmation seulement ; la même référence refusée la fois suivante, **même sous un autre opérateur** | ☐ |
| 10 | Blocage d'un portefeuille **par le gérant** (l'administrateur n'a pas ce bouton) | Le client est déconnecté ; plus de recharge ni de paiement, **ni confirmation d'une recharge assistée** ; déblocage possible | ☐ |
| 11 | Clôture de caisse | Le caissier saisit le comptage **avant** de voir l'attendu ; un écart apparaît en rouge au tableau de bord | ☐ |
| 12 | Tableau de bord, journal, export CSV | Bandeau vert « tout est cohérent » ; le CSV s'ouvre dans Excel avec accents corrects | ☐ |
| 13 | Coupure réseau pendant un paiement (mode avion côté client) | Aucun double débit ; au retour du réseau, l'état est cohérent | ☐ |
| 14 | Mauvais mot de passe 5 fois depuis le même téléphone | Verrouillé 15 minutes **pour cette adresse seulement** ; le même compte se connecte normalement depuis un autre réseau ; un numéro qui n'existe pas reçoit exactement les mêmes messages | ☐ |
| 15 | `npm run backup` puis restauration sur une autre base (même `.env`, donc même poivre) | `npm run check` : tout est cohérent | ☐ |
| 16 | L'administrateur crée un caissier | Un code d'activation à 8 chiffres s'affiche **une fois** ; aucun mot de passe n'est demandé ; le compte est « en attente d'activation » ; le caissier choisit son mot de passe (10 caractères minimum, un mot de passe trop simple est refusé) ; son statut passe à « Actif » | ☐ |
| 17 | L'administrateur ouvre *Clients* et *Gestion* | Aucun bouton Bloquer / Débloquer / Code oublié, pas de pages « À confirmer » ni « Paiements » | ☐ |
| 18 | Le caissier qui a créé un client tente de confirmer sa recharge assistée | Bouton « Confirmer » désactivé, raison affichée ; le gérant (ou un autre caissier, jusqu'à 20 000 FCFA) peut confirmer | ☐ |
| 19 | Création d'un compte gérant ou administrateur, puis relance de son accès | Les lignes « ALERTE » apparaissent en rouge dans *Journal et export* ; pour un caissier, « Nouveau code » coupe son ancien mot de passe | ☐ |
| 20 | Fin de journée sans clôture d'un caissier | Le tableau de bord du gérant liste « Espèces encaissées, pas encore clôturées » avec le nom du caissier | ☐ |
| 21 | Version 3. Le client ouvre *Messages* après une recharge, un paiement et un remboursement | Un message par opération, pastille rouge tant qu'ils ne sont pas lus ; l'onglet *Historique* reste la référence (un message n'est jamais une preuve) ; un message ne bloque jamais l'opération | ☐ |
| 22 | Le client ouvre *Nos stations* | Adresse, horaires et téléphone des stations renseignées ; **Itinéraire** ouvre l'application de cartes ; une station sans adresse n'affiche que son nom | ☐ |
| 23 | Paiement de 7 000 FCFA, puis *Mes récompenses* | 7 points (1 par tranche de 1 000 FCFA) ; une recharge n'en donne aucun ; les récompenses trop chères sont grisées avec « Il vous manque N points » | ☐ |
| 24 | Échange de points contre un bon, puis présentation à la caisse | Le bon s'affiche avec son code `XXXX-XXXX` et sa date limite (30 jours) ; les points baissent du coût ; le caissier vérifie, valide, remet la récompense ; **une seconde présentation est refusée** (« Ce bon a déjà été utilisé ») ; le solde en FCFA n'a pas bougé | ☐ |
| 25 | Le gérant ouvre *Récompenses* | Le bon apparaît « Utilisé » avec la station et la date ; code **masqué** (4 derniers caractères) ; pas de formulaire de création (réservé à l'administrateur) ; **Annuler le bon** sur un bon encore actif rend les points, une seule fois | ☐ |
| 26 | L'administrateur ajoute une récompense, puis la retire | Visible aussitôt côté client ; une fois retirée, elle n'est plus proposée mais les bons déjà émis restent valables | ☐ |
| 27 | Le client bloque lui-même son portefeuille : d'abord avec un **mauvais** code secret, puis avec le bon | Mauvais code : rien ne change. Bon code : « Portefeuille bloqué », plus de code de paiement (refus), demandes en cours annulées, **l'autre appareil est déconnecté**, le gérant voit « Bloqué par le client », **le client ne peut pas se débloquer** ; le gérant débloque après vérification d'identité | ☐ |
| 28 | Le client signale un problème (en citant un paiement) ; le gérant répond | Le gérant voit « signalements de clients à traiter » au tableau de bord ; après sa réponse, le client la lit **sur la page déjà ouverte** et dans ses messages ; **le solde n'a pas changé** ; l'administrateur n'a pas de bouton « Répondre » ; un second texte identique ne crée pas de doublon | ☐ |
| 29 | Mise à niveau depuis la version 2 : sauvegarde, copie du nouveau code, `npm run check`, démarrage, `npm run check` | Avant le premier démarrage, `npm run check` répond « la base est au schéma 2 et ce programme attend le schéma 3 » (code 2) ; après le démarrage : « Tout est cohérent » ; soldes et historiques identiques à ceux d'avant | ☐ |

## B. Essais avec de l'argent réel (très petits montants)

Prérequis : HTTPS en place, clés Wave et `PIN_PEPPER` saisis par la personne responsable (poivre sauvegardé à part), relecture du développeur terminée, plafonds du pilote actifs.

| # | Essai | Résultat attendu | OK |
|---|---|---|---|
| B1 | Recharge Wave de 500 FCFA par un membre de l'équipe, **sur Android et sur iPhone, application installée puis navigateur** | Redirection vers Wave, paiement, retour dans l'application, solde crédité une seule fois. Sur iPhone, le retour peut s'ouvrir dans Safari au lieu de l'application installée : le solde est crédité quand même, vérifiez-le en rouvrant l'application | ☐ |
| B2 | Comparer avec le relevé du compte marchand Wave | Montant, date et référence identiques | ☐ |
| B3 | Fermer l'application avant le retour de Wave | Le solde est crédité quand même (webhook, ou rattrapage sous une minute) | ☐ |
| B4 | Webhook : consulter les journaux du serveur pendant l'essai | Appel reçu, aucune erreur de signature | ☐ |
| B5 | Recharge Orange Money assistée de 500 FCFA | Le code marchand affiché est le bon ; la confirmation par le caissier crédite | ☐ |
| B6 | Un paiement en station de 1 000 FCFA, puis son remboursement | Cohérent avec la caisse et le journal | ☐ |
| B7 | Fin de journée : rapprochement complet (partie D) | Aucun écart | ☐ |
| B8 | Version 3 : un vrai paiement de quelques milliers de FCFA, un échange de points, un bon validé à la caisse, **la récompense remise** | Points, bon et récompense concordent ; le gérant retrouve le bon (« Utilisé », station, heure) ; le contrôle des comptes reste cohérent | ☐ |
| B9 | Version 3 : un membre de l'équipe bloque lui-même son portefeuille avec son vrai téléphone, puis le gérant le débloque | Le téléphone perdu serait bien déconnecté ; le déblocage ne se fait qu'en station, avec pièce d'identité | ☐ |

## C. Pilote de 8 semaines, une station

| Période | Qui | Objectif |
|---|---|---|
| Semaines 1 à 2 | Personnel volontaire de la station et quelques collègues | Détecter les erreurs d'usage, ajuster les textes et les fiches pratiques |
| Semaines 3 à 8 | Clients volontaires de la station, nombre limité (par exemple 50 à 100) | Mesurer l'usage réel, les écarts et le temps gagné en caisse |

Réunion de point chaque semaine (30 minutes) : incidents, écarts de caisse, recharges non créditées, retours des caissiers et des clients, décisions.

**Indicateurs à suivre** : nombre de clients actifs, paiements par jour, montant moyen, délai moyen entre « Envoyer au client » et « Paiement reçu », part des paiements refusés ou expirés, recharges par moyen (espèces, Wave, Orange), écarts de clôture, anomalies du contrôle des comptes, demandes d'assistance. Version 3 : points distribués, bons émis / validés / expirés, récompenses les plus demandées, nombre de signalements et délai moyen de réponse du gérant, portefeuilles bloqués par les clients eux-mêmes.

**Critères pour étendre à d'autres stations** (tous requis) :
- [ ] aucune anomalie du contrôle des comptes pendant tout le pilote ;
- [ ] tous les rapprochements quotidiens sans écart inexpliqué ;
- [ ] aucun incident de sécurité non résolu ;
- [ ] relecture de sécurité indépendante faite et corrections appliquées ;
- [ ] avis juridique écrit sur le cadre du circuit fermé, conditions d'utilisation et formalités de protection des données faites ;
- [ ] contrat de prestation et de licence signé ; articulation avec le contrat CYNOD / Sensoft tranchée ;
- [ ] décision de la direction sur le relèvement des plafonds.

**Critères d'arrêt immédiat** : anomalie du contrôle des comptes non expliquée en quelques heures, écart de rapprochement supérieur à un seuil fixé à l'avance (par exemple 10 000 FCFA), fuite d'une clé, fraude constatée. Dans ces cas : arrêt du service, application de la procédure d'incident (`docs/SECURITE.md`, partie 8).

## D. Rapprochement quotidien (10 minutes, par le gérant)

1. Tableau de bord du jour : le bandeau doit être **vert**.
2. **Recharges Wave** du tableau de bord = total des encaissements Wave Business du même jour (le jour comptable est le jour UTC, identique à l'heure de Dakar).
3. **Recharges confirmées** = total reçu sur le compte marchand Orange Money, hors recharges encore à confirmer (alerte « À confirmer » en haut du tableau de bord).
4. **Recharges en espèces** = somme des clôtures de caisse des caissiers ; tout écart est expliqué par écrit le jour même.
5. **Solde total des clients** : à reporter à la comptabilité, c'est la dette de l'entreprise envers ses clients (carburant à livrer). **Bons validés du jour** (*Récompenses*, filtre « Utilisés ») = récompenses effectivement remises par la boutique (stock, caisse) ; tout bon validé sans récompense remise est expliqué par écrit.
6. Exporter le CSV du mois en fin de mois et l'archiver.
7. **Chaque semaine**, par une personne qui n'est ni l'administrateur ni le développeur : relire dans *Journal et export* les lignes « ALERTE » (compte gérant ou administrateur créé, activé ou relancé ; solde au-dessus du plafond ; transaction Wave en double ; montant Wave différent) et les expliquer par écrit.
