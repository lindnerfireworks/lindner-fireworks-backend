# Vorbestellungen und Abholung 2026

Stand 17.12.2026. Online wird unverbindlich reserviert; Kaufabschluss und Zahlung erfolgen vor Ort.

- `ORDERS_OPEN_FROM=` (bewusst leer) erlaubt Reservierungen sofort; diese Einstellung ist unabhängig vom Abholkalender. `ORDERS_OPEN_UNTIL=2026-12-31T09:00:00+01:00` sperrt neue Reservierungen exakt am 31.12. um 09:00 Uhr österreichischer Zeit. Der Server prüft diese Grenze vor Bestands- und Mailaktionen.
- Erste mögliche Abholung: Samstag 07.11.2026 09–12 Uhr. Der 06.11.2026 ist für neue Abholtermine ausgeschlossen; bereits gespeicherte Reservierungen werden nicht geändert.
- Für reguläre Freitag-/Samstagstermine zählt der Eingang am Server in Europe/Vienna: bis Mittwoch Tagesende dasselbe Wochenende; ab Donnerstag das Wochenende der Folgewoche. Spätere Termine sind wählbar.
- Sondertermine 27.–31.12. täglich 08–12 Uhr verwenden `ORDER_LEAD_DAYS` (Standard ein Kalendertag). Am 31.12. sind vor 09:00 Uhr noch Reservierungen für denselben Vormittag möglich, dabei nur für noch nicht begonnene 10-Minuten-Zeiträume. Am 30.12. bleibt der 31.12. auswählbar. 24.–26.12. geschlossen; letzte Abholung 31.12. Keine reservierbare Abholung nach Saisonende.
- `GET /api/pickup-options` liefert die maßgebliche Terminliste samt Serverzeit. `POST /api/order` prüft `pickupDate` erneut. Clientzeit ist ohne Bedeutung. Alte Clients ohne Termin erhalten den ersten gültigen Termin.
- Bestehende Reservierungen behalten `abholtermin` und `pickupDate`. Erneute E-Mails/PDFs berechnen den Termin nicht neu. Wiederholungen verwenden dieselbe Request-ID und denselben Payload.
- Shaolin 6 kostet 109,90 €. Beim Start wird unter dem bestehenden Speicherlock ausschließlich eine fehlende `shaolin-6`-Zeile mit 3 Stück ergänzt. Vorhandene Stückzahlen werden nicht überschrieben. Alle anderen Produktzeilen und Reservierungen bleiben erhalten. `npm run seed` ist KEIN Deploymentbefehl.

## Prüfung

`node tests/preorder-calendar.cjs`: getrennte temporäre Testdaten, kontrollierte Zeit, abgefangener Mailversand. Kein echter Versand. Zusätzlich bestehen unabhängige HTTP-/Parallelitätsprüfungen im lokalen Auditordner. Produktionsstart bleibt `npm start`, eine Instanz mit persistentem `/app/data`.

## Rückweg

Bei Problemen zunächst neue Annahmen gezielt sperren (`ORDERS_OPEN_FROM=2026-11-01`, soweit dieses Datum noch in der Zukunft liegt) und einen geprüften Korrektur-/Revertcommit neu deployen. Frontend kann als neue Veröffentlichung aus dem gesicherten vorherigen Paket wiederhergestellt werden. Geschäftsdaten nicht pauschal aus einer alten Sicherung ersetzen: seit Freigabe könnten neue echte Reservierungen eingegangen sein. Vor jeder Reparatur aktuelle Vollsicherung erstellen und Vorgänge einzeln abgleichen. Der hinzugefügte Lagerdatensatz darf erhalten bleiben; früherer Katalog blendet ihn aus.
