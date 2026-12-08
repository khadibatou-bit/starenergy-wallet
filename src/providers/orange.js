// Orange Money (Sénégal)
//
// ÉTAT : recharge « assistée » uniquement.
//   Le client paie le code marchand Orange Money de la station, puis déclare la référence de la transaction
//   (celle du SMS de confirmation). Le caissier ou le gérant vérifie le SMS / le relevé marchand et confirme.
//
// L'API de paiement automatique d'Orange Money n'est PAS branchée dans cette version : sa documentation technique
// (authentification, création de paiement, notification) n'a pas pu être vérifiée à la source officielle, et un
// branchement « à l'aveugle » sur de l'argent réel serait dangereux. Quand Orange aura remis l'accès et la
// documentation à l'entreprise, ce fichier est l'endroit où ajouter l'appel ; la fonction settle() de topups.js
// (idempotente, comparant montant et référence) peut être réutilisée telle quelle.

export function apiAvailable() {
  return false;
}

export function assistedInfo(cfg) {
  return {
    enabled: !!cfg.orange.merchantCode,
    merchantCode: cfg.orange.merchantCode || null,
  };
}
