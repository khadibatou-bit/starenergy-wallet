# Fiches pratiques

À imprimer, une page chacune. Remplacez les numéros d'assistance.

---

## Fiche caissier : encaisser avec Star Energy Wallet

**Encaisser un client**
1. Appuyez sur **Encaisser un client**.
2. Demandez au client d'ouvrir l'application et de toucher **Payer à la caisse** : un code de 8 chiffres s'affiche (valable 2 minutes).
3. Saisissez le **code** et le **montant**, puis **Envoyer au client**.
4. Le client accepte sur son téléphone. Attendez **« Paiement reçu »** avant de servir ou d'imprimer le ticket.
5. Si l'écran affiche « Pas de paiement », rien n'a été débité : recommencez ou encaissez autrement.

**Recharger en espèces** : *Recharger en espèces*, numéro du client, montant reçu, vérifiez le nom affiché, **Créditer le solde**, puis confirmez. Ne créditez jamais avant d'avoir l'argent en main.

**Nouveau client** : *Nouveau client*, nom et numéro. Un code d'activation de 8 chiffres s'affiche **une seule fois** : remettez-le au client, qui touche « Activer mon compte » dans l'application. Valable 72 heures.

**Recharge Wave ou Orange Money « à confirmer »** : le client a payé le code marchand et déclaré une référence. Dans *À confirmer*, comparez la **référence et le montant** avec le SMS ou le relevé du marchand. Si tout correspond : **Confirmer**. Sinon : **Refuser** avec le motif. *Vous ne pouvez pas confirmer la recharge d'un client dont vous avez créé le compte, ni plus de 20 000 FCFA par recharge, ni plus de 60 000 FCFA dans la journée : le bouton est alors grisé et la raison s'affiche. Demandez à une collègue ou au gérant.*

**Erreur d'encaissement** : *Paiements du jour*, **Rembourser** (votre propre encaissement, dans les 10 minutes), motif obligatoire. Au-delà : demandez au gérant.

**Fin de poste** : *Clôture de caisse*. **Comptez d'abord l'argent**, saisissez le total compté. L'application compare ensuite avec les recharges en espèces de votre poste. La déclaration est définitive.

**Bon de fidélité** : le client affiche son bon dans **Mes récompenses** (un code du type `K7M2-9QXA`). Touchez *Bon de fidélité*, saisissez le code, **Vérifier le bon**. L'écran donne la récompense, le prénom du client et la date limite. Si le client est devant vous : **Valider le bon**, *puis* remettez la récompense. Un bon ne sert **qu'une fois** et ne s'annule plus une fois validé. « Bon introuvable », « Ce bon a déjà été utilisé », « Ce bon a expiré », « Ce bon a été annulé » ou « Portefeuille bloqué : ne remettez pas la récompense » : ne remettez rien. Après 5 codes faux en une minute, l'écran se bloque un moment : ne cherchez pas à deviner, demandez au client de réafficher son bon ou appelez le gérant.

**Ne faites jamais** : demander le code secret du client, noter un code à l'avance, encaisser sans attendre « Paiement reçu », créditer un solde « pour dépanner », valider un bon quand le client n'est pas devant vous.

---

## Fiche gérant : la journée

*Cette fiche est celle du gérant. L'administrateur consulte les rapports et gère les comptes du personnel ; il ne confirme pas les recharges, ne bloque pas de portefeuille et ne relance pas l'accès d'un client. Il tient aussi le **catalogue des récompenses** (*Récompenses* : nom, description, coût en points, proposée ou retirée) et la fiche de chaque station (*Équipe et stations* : adresse, téléphone, horaires), que les clients voient dans « Nos stations ». Il lit les signalements et les bons sans pouvoir y répondre ni les annuler.*

**Matin** : ouvrez *Gestion > Tableau de bord*. Le bandeau doit être **vert** (« tout est cohérent »). S'il est rouge, n'exploitez plus l'application et prévenez le développeur. Un bandeau jaune « signalements de clients à traiter » vous renvoie vers *Signalements*.

**Pendant la journée**
- *À confirmer* : traitez les recharges déclarées (voir la fiche caissier).
- *Clients* : recherchez un client par nom ou numéro. **Bloquer** si le téléphone est perdu ou volé. Le client peut aussi avoir bloqué lui-même son portefeuille : la ligne indique alors « Bloqué par le client ». **Vous seul débloquez**, après avoir vérifié l'identité (pièce d'identité) en station. **Code oublié** : même vérification, puis générez un nouveau code d'activation et remettez-le en main propre.
- *Paiements* : remboursez une erreur (motif obligatoire, une seule fois). Les points gagnés sur ce paiement sont repris ; s'ils sont déjà dépensés, une alerte s'écrit au journal.
- *Signalements* : un client décrit un problème (paiement contesté, recharge absente, points manquants…). Lisez, vérifiez dans *Paiements* ou au journal, puis **Répondre** : le client lit votre réponse dans l'application. **Une seule réponse, définitive** : relisez avant d'envoyer, ne demandez jamais le code secret. Un signalement ne change jamais le solde : si une correction est justifiée, faites un remboursement ou une recharge, visibles au journal.
- *Récompenses* : le catalogue et les bons des clients (code masqué : seuls les 4 derniers caractères sont visibles). **Annuler le bon** (motif obligatoire) rend les points au client : à faire pour une erreur de la station ou un geste commercial sur un bon expiré. Un bon déjà validé ne s'annule pas.

**Soir** : les clôtures de caisse apparaissent sur le tableau de bord ; un écart est en rouge. Faites le rapprochement (Wave, Orange Money, espèces) décrit dans `PLAN_DE_TEST.md`, partie D. Reportez le **solde total des clients** à la comptabilité.

**Fin de mois** : *Journal et export*, téléchargez le CSV et archivez-le.

**Équipe** : créez les caissiers dans *Équipe*. Un **code d'activation** de 8 chiffres s'affiche **une seule fois** : remettez-le **en main propre** à la personne, après avoir vérifié son identité. Elle ouvre l'onglet « Personnel », touche « Activer mon compte » et **choisit elle-même son mot de passe** : vous ne le connaîtrez jamais. Mot de passe oublié : **Nouveau code** (l'ancien mot de passe est coupé). Désactivez le compte d'une personne qui quitte le poste, ne le supprimez pas.

**Chaque soir** : sur le tableau de bord, la liste « Espèces encaissées, pas encore clôturées » doit être vide une fois que tous les caissiers ont clôturé. Un nom qui reste d'un jour à l'autre signale une caisse jamais clôturée.

**Ne confirmez jamais** une recharge sans avoir comparé la référence au SMS ou au relevé du marchand, même pour un collègue ou un client connu.

---

## Fiche client : utiliser le portefeuille

**Première fois**
1. Donnez votre numéro de téléphone au caissier : il crée votre compte et vous remet un **code d'activation** (8 chiffres, valable 72 heures).
2. Ouvrez l'application, touchez **Activer mon compte**, saisissez votre numéro, le code d'activation, puis choisissez un **code secret à 6 chiffres** (pas 123456). Ne le dites à personne, pas même au personnel.
3. Pour l'avoir sur l'écran d'accueil : Android, menu du navigateur > « Installer l'application » ; iPhone, Safari > Partager > « Sur l'écran d'accueil ».

**Recharger** : onglet *Recharger*, puis Wave (paiement dans l'application Wave, solde mis à jour automatiquement), Orange Money (payez le code marchand affiché, puis saisissez la référence reçue par SMS ; la station confirme), ou espèces à la caisse.

**Payer le carburant** : touchez **Payer à la caisse**, donnez le code de 8 chiffres au caissier, puis **acceptez** la demande qui apparaît sur votre téléphone après avoir vérifié le montant.

**Limites du pilote** : solde de 100 000 FCFA au maximum, recharge de 50 000 FCFA au maximum. Le solde ne sert qu'à payer en station : il ne peut pas être envoyé à une autre personne.

**Mes points et mes récompenses** : chaque tranche de 1 000 FCFA **payée en station** vous rapporte 1 point (les recharges n'en rapportent pas). Touchez **Mes récompenses** sur l'accueil : choisissez une récompense et touchez **Échanger**. Un **bon** s'affiche avec un code (`XXXX-XXXX`) : montrez-le au caissier **avant la date limite (30 jours)**. Retrouvez-le à tout moment dans *Mes récompenses*. Un bon n'est pas de l'argent : il ne s'ajoute pas à votre solde et ne se transfère pas. Un bon périmé ne rend pas les points (parlez-en au gérant). Vous pouvez avoir 5 bons à utiliser au plus.

**Mes messages** : l'onglet **Messages** (pastille rouge = message non lu) garde la trace de vos recharges, paiements, remboursements, du solde bas et du blocage. Ils ne s'affichent que lorsque vous ouvrez l'application : ce n'est pas un SMS. En cas de doute, c'est l'onglet *Historique* qui fait foi.

**Nos stations** : sur l'accueil, **Nos stations** donne l'adresse, les horaires et le téléphone de chaque station. **Itinéraire** ouvre l'application de cartes de votre téléphone.

**Un problème ?**
- *J'ai payé avec Wave mais mon solde n'a pas changé* : dans *Recharger*, touchez **Actualiser** sur la recharge. Sans effet après quelques minutes, venez en station avec le SMS de Wave.
- *J'ai perdu ou on m'a volé mon téléphone* : depuis un autre téléphone, ouvrez l'application, connectez-vous avec votre numéro et votre code secret, puis *Compte* > **Bloquer mon portefeuille** (votre code secret est redemandé). Plus personne ne peut payer avec votre solde, qui reste intact. Pour débloquer, présentez-vous à la station avec une pièce d'identité : **seul le gérant débloque**. Pas d'autre téléphone ? Venez ou appelez la station : le gérant bloque pour vous.
- *J'ai oublié mon code secret* : venez en station avec une pièce d'identité ; le gérant vous remet un nouveau code d'activation.
- *Une demande de paiement que je ne reconnais pas* : touchez **Refuser** et prévenez la station.
- *Un paiement affiché deux fois, des points manquants, une recharge absente…* : *Compte* > **Signaler un problème**. Choisissez le sujet, l'opération concernée si vous la trouvez dans la liste, décrivez ce qui s'est passé (10 à 500 caractères), **Envoyer au gérant**. Sa réponse s'affiche dans l'application et dans vos messages. Vous pouvez avoir 3 signalements en attente au plus. Un signalement ne modifie jamais votre solde : c'est le gérant qui décide d'une correction. **N'écrivez jamais votre code secret.**
