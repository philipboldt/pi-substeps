# Arbeitsweise in diesem Repository

## Coding-Vorhaben: erst planen, dann in Substeps ausführen

Wenn eine Aufgabe Coding bedeutet (neue Funktion, Refactoring, Bugfix mit
mehreren Schritten, Migration über mehrere Dateien), dann nicht sofort
implementieren, sondern:

1. **Untersuchen** – relevante Dateien und Code pfade lesen, Ist-Zustand verstehen.
2. **Planen** – `substeps_plan` mit einem klaren Goal und einer Schrittliste.
   Jeder Schritt hat einen kurzen Titel und eine vollständige, in sich
   geschlossene Task-Beschreibung (der Subagent hat keinen Kontext außer der
   Task und dem mitgegebenen Context). Reihenfolge so wählen, dass frühe
   Schritte keine Annahmen späterer Schritte brauchen.
3. **Ausführen** – Schritt für Schritt `substeps_step` (Option `context` für
   Entscheidungen/Notizen aus früheren Schritten, `watch` nur wenn der Nutzer
   den Live-Trace sehen will).
4. **Reviewen** – Ergebnis jedes Schritten prüfen (lesen, `npm test`,
   `npm run typecheck`, wo sinnvoll), erst dann den nächsten Step starten.
5. **Abschließen** – wenn alle Schritte durch sind: kurz zusammenfassen, was
   geändert wurde und ob Tests/Typecheck grün sind.

### Wann NICHT planen

- Reine Fragen, Erklärungen, Suche, Read-only-Inspektion.
- Triviale Einzelschritte (eine kleine Edit, ein `ls`, ein Testlauf).
- Der Nutzer sagt explizit "mach es direkt" / "ohne Substeps".

Faustregel: **<= 2 Dateien und < 15 Minuten → direkt; sonst Substeps.**

## Regel für Substeps-Subagenten (kein Re-Planen!)

Wenn du ein Subagent bist, der über `substeps_step` einen einzelnen Step
ausführt: Du führst **nur den Task dieses Steps** aus. Du planst nicht neu,
ruufst `substeps_plan`/`substeps_step` nicht selbst auf und startest keine
weitere Substep-Orchestrierung – auch wenn diese Datei es für die
Haupt-Session verlangt. Ergebnis + kurze Zusammenfassung zurückgeben genügt.