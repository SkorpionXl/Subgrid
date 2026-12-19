# SubGrid – Subwoofer Array Designer

Subwoofer-Arrays für die Veranstaltungstechnik planen: Publikum, Bühne, Ruhezone, Aufstellfläche und Wände
zeichnen – ein Optimierer mit Vorwissen probiert alle Lehrbuch-Anordnungen breit durch, züchtet jede per Evolution
weiter und liefert Aufstellung + DSP-Werte (Delay, Gain, Polarität) pro Kanal.

## Download

Unter **[Releases](../../releases/latest)**:

| Datei | Was |
|---|---|
| `SubGrid-Studio-Setup.exe` | **Studio** – voller Umfang, Installation nur für deinen Benutzer (keine Admin-Rechte), Startmenü, `.subgrid`-Dateien per Doppelklick |
| `SubGrid-Lite.exe` | **Lite** – direkt starten, nichts installieren |
| `SubGrid-Lite.html` | **Lite** im Browser – funktioniert auch offline |

Windows warnt bei unsignierten Programmen („Der Computer wurde durch Windows geschützt“):
**Weitere Informationen → Trotzdem ausführen**.

Falls das Programmfenster (Microsoft Edge WebView2) auf einem PC nicht startet, öffnet sich SubGrid automatisch
im Standard-Browser. Protokoll: `%LOCALAPPDATA%\SubGrid\subgrid.log`.

## Lite vs. Studio

| | Lite | Studio |
|---|:-:|:-:|
| Zonen zeichnen/malen (Publikum, Bühne, Ruhezone, Aufstellfläche, Sperrfläche) | ✓ | ✓ |
| Optimierer: Vorwissen + Evolution (Sichtung → Populationen im Rennen → Finale + Freiform), Protokoll, Populations-Ansicht | ✓ | ✓ |
| Messen, Analyse (Polar, Winkelkarte, Frequenzgang), Rechner, Export CSV/DSP/PNG | ✓ | ✓ |
| Wände mit Reflexionen (1. + 2. Ordnung), Raum-Assistent | – | ✓ |
| Hallenplan als Hintergrund, kalibrieren | – | ✓ |
| Topologien gezielt an-/abwählen, gründliche Suche | – | ✓ |

## Aufbau

- `src/core/` – Rechenkern ohne Oberfläche
  - `engine.js` Physik (Punktquellen, komplexe Summe, Spiegelquellen für Wände), Zonen, Bewertung (Scorer)
  - `families.js` Vorwissen: Topologien (Broadside, Arc, Cardioid, Gradient, End-Fire, Split, Cardioid-Bogen,
    Mitte + Außen, gelenkte Linie), Regeln, Publikumsrichtung, Machbarkeit
  - `evolve.js` Evolution: eine Population pro Ansatz, Differential Evolution (wie Subarray, selbst-anpassend nach
    JADE: Kreuzung, Mutation, Auslese, Archiv), Auffrischen bei Stillstand, Feinschliff per Pattern-Search
  - `live.js` Optimierer: Sichtung mit Lehrbuch- und Zufalls-Startpunkten → jede Topologie × Variante bekommt ihre
    Population → Rennen mit gleichem Budget pro Runde → Finale mit Freiform; „Mein Setup verbessern“ (Population
    rund um das eigene Setup)
  - `runner.js` gleicher Ablauf im Web Worker oder im Hauptthread
- `src/ui/` – Oberfläche (Plan + Werkzeuge, Analyse, Tabellen, Panels, Dateien, Plattform, Editionen)
- `app/` – Windows-Programm (Go): lokaler Server mit Token, WebView2-Fenster, native Dialoge,
  Browser-Fallback, Protokoll (`app.go` portabel, `win.go` Windows, `other.go` Test-Server für Linux)
- `installer/` – NSIS-Installer (Studio)
- `.github/workflows/build.yml` – baut auf Windows, startet die .exe als Selbsttest, veröffentlicht Releases

## Bauen

    npm ci
    ./release.sh          # braucht node, go ≥ 1.24, makensis (NSIS 3) – Ergebnis in dist/

Einzeln: `node build.mjs` erzeugt `app/web/` (für die .exe), `dist/SubGrid-Lite.html` und `dist/artifact.html`.

## Optimierer – wie er sucht

1. **Sichtung (breit):** jede Topologie (Broadside, Arcs, Cardioid, Gradient, End-Fire, Split, Mitte + Außen,
   gelenkte Linie …) in allen Varianten (Spalten, Stapel, Reihen), mit Lehrbuch-Startpunkten aus der Physik plus
   Zufallsstarts innerhalb derselben Regeln. Schnell, bei einer Temperatur.
2. **Evolution pro Ansatz:** jede Topologie × Variante bekommt ihre eigene Population. Kinder entstehen aus Eltern,
   einem der Besten und der Differenz zweier anderer (Kreuzung + Mutation); ein Kind ersetzt seinen Elternteil nur,
   wenn es mindestens so gut ist. Verschiedene Topologien werden nie gemischt – dazwischen liegen nur schlechte
   Aufstellungen.
3. **Rennen:** drei Runden, jede Population bekommt pro Runde das gleiche Budget, die schwächere Hälfte scheidet aus
   (Runde 1 behält die beste Variante jeder Topologie).
4. **Finale:** die besten vier züchten weiter, „Freiform“ züchtet zusätzlich Verschiebungen einzelner Stacks des
   Spitzenreiters, der Beste wird immer wieder per Feinschliff poliert. Stagniert eine Population, wird sie
   aufgefrischt (die Besten bleiben).

Gleicher Startwert = gleiches Ergebnis; der Würfel probiert andere Varianten. `node test/bench.mjs` misst den
Optimierer gegen v2.2 (gleiche Szenarien, gleiche Zeit).

## Roadmap

- **3.0 – RTA:** Echtzeit-Analyzer für Messmikrofone als eigener Tab (nächste Vollversion)
- später: Lautsprecher-Planer (Tops als Punktquelle und Line-Array, Seitenansicht, 6-dB-Methode),
  Hallen-CAD / DXF, Rigging-Plausibilität, Packliste + PDF

## Release

Auf GitHub ein Release veröffentlichen (Releases → Draft a new release → Tag z. B. `v2.3.0` → Publish) – die Action baut, testet und hängt die Dateien automatisch an.
