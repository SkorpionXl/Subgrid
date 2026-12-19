**Downloads** – unten bei *Assets*:

| Datei | Was |
|---|---|
| `SubGrid-Studio-Setup.exe` | **Studio** – voller Umfang, Installation nur für deinen Benutzer (keine Admin-Rechte) |
| `SubGrid-Lite.exe` | **Lite** – direkt starten, nichts installieren |
| `SubGrid-Lite.html` | **Lite** im Browser, auch offline |

Windows-Warnung „Der Computer wurde durch Windows geschützt“: *Weitere Informationen → Trotzdem ausführen* (Programm ist nicht signiert).

**Neu in 2.3 – Optimierer mit Evolution**
- **Erst breit, dann Evolution:** Sichtung aller Topologien × Varianten mit Lehrbuch- *und* Zufalls-Startpunkten. Danach bekommt jeder Ansatz seine eigene Population, die per Differential Evolution gezüchtet wird (wie bei Subarray, selbst-anpassend): die Guten kreuzen und mutieren, die Schlechten fliegen raus. Verschiedene Topologien werden nie gemischt – dazwischen liegen nur schlechte Aufstellungen.
- **Rennen + Finale:** gleiches Budget für jede Population pro Runde, die schwächere Hälfte scheidet aus. Ab Runde 2 züchten zwei Freiform-Populationen (aus den zwei besten Ansätzen) Verschiebungen einzelner Stacks; der Beste jeder Population wird zwischendurch direkt feingeschliffen.
- **Messbar besser:** Benchmark gegen 2.2 (6 Szenarien × 3 Startwerte, je 30 s, beide mit dem neuen Rechenkern): in 15 von 18 Läufen besser, Bewertung im Schnitt −2,1 – z. B. Festival 6,64 → 5,35, Publikum im Halbkreis 11,5 → 6,0, ohne Delay 27,0 → 22,6, mit Wänden 7,94 → 7,23. In den ersten Sekunden ist er bei großen Setups (16 Boxen) und mit Wänden noch etwas langsamer als 2.2.
- **Rechenkern ~3,8× schneller** (schnellere Winkelfunktionen, Boxen eines Stacks teilen sich die Rechnung) – Ergebnisse gleich (Abweichung < 0,00001).
- **Live-Ansicht der Populationen** (jeder Punkt eine Variante, links = besser), Protokoll mit Generationen, pro Ergebnis „wie entstanden“.
- **„Mein Setup verbessern“** züchtet jetzt ebenfalls eine Population rund um dein Setup.
