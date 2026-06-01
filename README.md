# Navigator IDF v2 — Navigation hors-ligne (Poco F6 Pro)

PWA de navigation hors-ligne pour Paris + Yvelines. Optimisée pour le Poco F6 Pro
(GNSS dual-frequency L1+L5 multi-constellation, accéléromètre, boussole — pas de baromètre).

## Nouveautés v2

- **Détection d'activité automatique** : immobile / marche / course / vélo / véhicule, par analyse de l'accéléromètre (variance + fréquence dominante) combinée à la vitesse GNSS
- **Distance adaptative** : podomètre à pied/course, intégration de vitesse à vélo/véhicule
- **Validation altitude GNSS vs carte** (remplace le baromètre absent) : détecte les fix GNSS douteux
- **Thème jour/nuit automatique** par calcul de la hauteur du soleil (100 % hors-ligne, sans capteur de lumière)
- **Traces GPX** exportables
- **Points d'intérêt (POI)** personnalisés, persistants

## Ce que fait l'app

- Carte OpenStreetMap **hors-ligne** (tuiles en IndexedDB)
- Position via **GNSS multi-constellation** (GPS, Galileo, GLONASS, BeiDou, QZSS, NavIC) avec fallback **navigation à l'estime**
- Détection auto du mode de déplacement
- Comparaison altitude GNSS / altitude carte → indicateur de cohérence
- Recalage manuel d'un tap, trace du parcours, boussole instrumentée
- Thème qui suit le soleil

## Installation sur Poco F6 Pro

### Serveur HTTPS requis (pour les capteurs)

**Le plus simple : GitHub Pages** (compte `fredo-aldo-create`)

```bash
cd navigator-v2
git init && git add . && git commit -m "Navigator IDF v2"
git branch -M main
git remote add origin https://github.com/fredo-aldo-create/navigator-idf.git
git push -u origin main
```

Puis Settings → Pages → branche `main` / root. URL : `https://fredo-aldo-create.github.io/navigator-idf/`

**Alternative test rapide : Cloudflare Tunnel**

```bash
cd navigator-v2
python3 -m http.server 8000   # terminal 1
cloudflared tunnel --url http://localhost:8000   # terminal 2
```

### Installer la PWA

Dans Chrome sur le Poco F6 Pro : ouvre l'URL → menu ⋮ → **Installer l'application**.

### Premier lancement (en Wi-Fi)

1. Menu ☰ → **Télécharger tuiles Paris+Yvelines** (~200-400 Mo)
2. **Télécharger altitudes (DEM)** (~quelques Mo)
3. Ensuite : 100 % hors-ligne

## Utilisation

| Action | Effet |
|---|---|
| **DÉMARRER** | Active GNSS + capteurs |
| **RECALER** | Tape la carte pour fixer ta position (corrige la dérive) |
| **ENREGISTRER** | Démarre/arrête l'enregistrement d'une trace GPX |
| **CENTRER** | Recentre la carte sur ta position |

**Panneau de données** : latitude, longitude, altitude GNSS, altitude carte, écart, cap, pas,
distance, précision. **Activité** et **cohérence** en haut.

**Cohérence (altitude GNSS vs carte) :**
- 🟢 OK : écart < 20 m → fix GNSS fiable
- 🟡 ÉCART : 20-50 m → prudence
- 🔴 DOUTEUX : > 50 m → le GNSS est peut-être dégradé (réflexions urbaines)

## Capteurs du Poco F6 Pro

| Capteur | État | Usage |
|---|---|---|
| GNSS dual L1+L5 | ✅ Excellent | Position primaire, précision 1-3 m en extérieur dégagé |
| Accéléromètre | ✅ | Podomètre + détection d'activité |
| Boussole | ✅ | Cap (calibrer en faisant des 8) |
| Baromètre | ❌ Absent | Remplacé par altitude GNSS |
| Bluetooth/Wi-Fi scan | ⚠️ | Inaccessible en PWA (nécessiterait app native) |

## Détection d'activité — comment ça marche

L'app analyse 4 secondes d'accélération en continu :
- **Variance** du signal → intensité du mouvement
- **Fréquence dominante** (DFT) → rythme (pas de marche ≈ 1.4-2.6 Hz, course ≈ 2.5-3.5 Hz)
- **Énergie haute vs basse fréquence** → vibrations de roulement (vélo/véhicule)
- **Vitesse GNSS** → arbitrage final (vélo < 25 km/h < véhicule)

Précision attendue : 85-95 % après quelques secondes. Les seuils sont dans `CONFIG`
(app.js) et ajustables après tests terrain.

## Limites

- **Estime à pied** : 5-15 % d'erreur sur la distance → recaler régulièrement
- **Estime vélo/véhicule** : approximative sans GNSS, recaler souvent
- **Tunnels/métro** : pas de GNSS, position figée → recaler à la sortie
- **Zone plate** (Paris intra-muros) : la validation altitude est moins discriminante
- **Stockage** : ~300-500 Mo (tuiles + DEM)

## Réglages dans le menu

- **Source de position** : Auto / Estime seule (test hors-GPS) / GNSS seul
- **Thème** : Auto (soleil) / Jour forcé / Nuit forcé
- **Longueur de pas** : ajuster pour calibrer le podomètre
- **Diagnostic capteurs** : vérifier ce qui est actif + activité détectée en direct

## Architecture du code (app.js)

Modules indépendants : `Storage` (IndexedDB), `DEM` (altitudes), `ActivityDetect`
(classification), `Sensors` (GNSS/boussole/accéléromètre), `DeadReckoning` (estime
adaptative), `Coherence` (validation altitude), `SolarTheme` (jour/nuit), `Track` (GPX),
`POI`, `Tiles` (téléchargement OSM), `UI` (carte + panneaux).

## Tests recommandés

1. **Maison** : diagnostic capteurs, vérifier que l'activité passe à "IMMOBILE"
2. **Marche quartier** : vérifier détection "MARCHE" + comptage de pas
3. **Test hors-GPS** : menu → Source = "Estime uniquement", marcher 500 m, observer la dérive
4. **Vélo** : vérifier que l'activité passe à "VÉLO" et que la distance suit
5. **Voiture** : vérifier "VÉHICULE" et la cohérence altitude

Note les seuils qui ne collent pas (activité mal détectée, pas mal comptés), on les
ajustera dans `CONFIG`.
