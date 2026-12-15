# Rechnungen und Tagesdruck

Stand15.12.2026. Nur fuer oesterreichische Inland-Barverkaeufe bei tatsaechlich angewandter Kleinunternehmerbefreiung und ohne bestehende Registrierkassenpflicht.

## Bedienung
In der privaten Bestellansicht steht pro Abholtag `Rechnungen vorbereiten`. Dies speichert fuer offene, nicht stornierte Reservierungen feste vorgesehene Nummern und unveraenderliche Artikel-/Preis-Snapshots. Danach `Tagespaket drucken` oeffnen. Ein Kunden- und ein Verkaeuferexemplar pro Bestellung, bei langen Bestellungen mehrere Seiten. Erneute Vorbereitung nutzt vorhandene Nummern, neue Bestellungen bekommen die naechste Nummer. Der Druckdownload selbst schreibt nichts.

Die ausgedruckte Vorbereitung ist noch kein Zahlungsbeleg. Bei tatsaechlicher Uebergabe und Zahlung beide Exemplare mit tatsaechlichem Liefer-/Belegdatum, Barzahlungsdatum und erhaltenem Betrag vervollstaendigen. Verkaeuferexemplar aufbewahren. Am selben Tag in der Bestellung `Abholung & Barzahlung bestaetigen` verwenden. Der Dialog nennt den vollen Betrag. Nur bei vollstaendiger unveraenderter Uebergabe und vollstaendig erhaltener Barzahlung bestaetigen. Dann wird die Bestellung gekauft markiert und eine endgueltige Rechnung samt Barbeleg mit den echten Tagesdaten gespeichert. Keine automatische E-Mail, kein erneuter Bestandsabzug.

Die endgueltige Einzel-PDF wird als Originalbytes mit SHA256 archiviert. Wiederholte Downloads geben das Original. Tagespakete kopieren die geprueften Originalseiten und rendern ausgestellte Belege nicht neu. Kein stilles Aendern bereits ausgestellter Rechnungen. Artikelabweichungen, Teilzahlungen, Rueckzahlungen oder spaetere Korrekturen brauchen gesonderte Bearbeitung und werden nicht als volle Zahlung gebucht.

## Umstieg
- Letzte manuelle Rechnungsnummer laut Lukas:18. Naechste vorgesehene Nummer:19.
- Diese Woche bis20.12.2026 wurde bereits handschriftlich vorbereitet. Neue Tagespakete erst fuer Abholdaten ab21.12.2026.
- Seriennummern stehen getrennt in `salesLedger.json`; die historischen Reservierungszaehler sind keine Verkaufsrechnungszaehler.
- Eine einmal reservierte Nummer wird auch bei Nichtabholung/Storno nicht erneut vergeben. Das vorbereitete Dokument wird dann nicht mehr als offene Abholung gedruckt.
- Beim Erststart werden weder historische Bestellungen umgeschrieben noch Rechnungsnummern vergeben. Keine echten Rechnungen als Deploymenttest erzeugen.
- Falls nach dem Stand18 weitere Rechnungen handschriftlich geschrieben werden, muss der Zaehler vor der ersten digitalen Vorbereitung abgeglichen werden.

## Inhalt der kombinierten Rechnung/Barbeleg
Vollstaendiger Verkaeufername und Anschrift, eindeutige fortlaufende Belegnummer, Ausstellungsdatum, tatsaechlicher Liefer-/Leistungstag, handelsuebliche Artikelbezeichnungen und Mengen, Gesamtentgelt und tatsaechlich erhaltener Barbetrag, Kleinunternehmerbefreiungshinweis ohne gesonderten USt-Ausweis. Einzelpreise und Kundenname dienen freiwillig der klaren Zuordnung. Persoenliche Steuernummer, UID fuer diese befreiten Inlandumsaetze, Kundenanschrift, Logo, IBAN, Unterschrift und Kontaktangaben sind keine allgemeinen Pflichtangaben der hier einschlaegigen vereinfachten Rechnung.

Seit2025 ist fuer befreite Kleinunternehmer die vereinfachte Rechnung nach §11 Abs6 UStG unabhaengig vom Betrag moeglich. Eine fortlaufende Nummer bleibt beim kombinierten Barbeleg nach §132a Abs3 BAO trotzdem erforderlich. Keine pauschale Feststellung der persoenlichen Steuerbefreiung allein aus dieser Software ableiten.

Quellen geprueft15.12.2026:
- https://www.ris.bka.gv.at/NormDokument.wxe?Abfrage=Bundesnormen&Gesetzesnummer=10004873&Paragraf=11
- https://www.ris.bka.gv.at/NormDokument.wxe?Abfrage=Bundesnormen&FassungVom=2026-10-01&Gesetzesnummer=10003940&Paragraf=132a
- https://www.usp.gv.at/themen/steuern-finanzen/umsatzsteuer-ueberblick/weitere-informationen-zur-umsatzsteuer/vorsteuerabzug-und-rechnung/kleinbetragsrechnungen.html
- https://findok.bmf.gv.at/findok/volltext?segmentId=b30705c6-b74c-4a24-a33b-db227df155a6 (Abschnitt4.4, Rechnungsvorbereitung)

## Speicherung und Sicherung
Endgueltiger Beleg und Bestellstatus werden ueber das wiederanlaufbare Journal zusammen gespeichert. Stammdaten/Artikel/Preis werden im Beleg festgehalten. Ein vollstaendiges Backup Schema4 umfasst salesLedger samt Original-PDFs. Die aktualisierten Windows-DPAPI-Skripte unter ops sichern und stellen dieses Rechnungsbuch ebenfalls wieder her. Eine alte Sicherung ohne Rechnungsbuch darf nach dem Digitalstart nicht ohne Belegabgleich als Produktion gestartet werden. Mindestens sieben Jahre ab Ende des Belegjahres aufbewahren (2026 bis Ende2033, ggf. laenger bei anhaengigem Verfahren). Die normale Reservierungsbereinigung loescht das separate Rechnungsarchiv nicht.

Authentifizierung ausschliesslich per bestehender Admin-Session (SameSite/Originpruefung) oder Bearer. Keine Schluessel in URLs, keine oeffentliche Belegablage. Alle PDFs no-store/private/noindex. Kein Registrierkassenersatz bei spaeter eintretender Registrierkassenpflicht.

## Endpunkte
- POST /api/admin/invoices/prepare body {day:'YYYY-MM-DD'}
- GET /api/admin/invoices/print?tag=YYYY-MM-DD
- GET /api/admin/invoices/{orderUUID}.pdf
- POST /api/admin/invoices/complete body {id:orderUUID,expectedNumber:19,confirm:'CASH-RECEIVED'}

Tests: npm run test:invoices sowie bestehende Pack-, Auth-, Storno-, Abholkalender- und Produktpruefungen. Nur synthetische isolierte Testdaten und abgefangene externe Mailaufrufe.
