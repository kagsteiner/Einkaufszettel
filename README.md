# Zettel

Nach langen Jahren mit Bring!, das schon funktioniert, aber nicht die Features hat, die ich im täglichen Leben brauche, musste eine selbstgeschriebene App her.

## Features

- Entweder wie ein richtiger Einkaufszettel oder in einer Kachelansicht.
- Unterstützung von Haushalten: Mehrere Personen können gemeinsam die Listen des Haushalts bearbeiten.
- Realistischere Produktfotos von über 200 Produkten.
- Fotografiere jedes Rezept und verwandle es automatisch in Einträge im Einkaufszettel (nachbearbeitbar).
- Auch z. B. englische Rezepte funktionieren und werden in deutsche Produkte und Mengeneinheiten umgerechnet.
- Voice Mode: Wenn du vor dem Kühlschrank stehst, diktiere einfach, was fehlt. Die App macht daraus Einträge im Einkaufszettel (auch nachbearbeitbar).
- Die App analysiert regelmäßige Käufe und bietet sie als Vorschlagsliste an.
- Änderbare Liste von Dingen, die man zu Hause hat (Salz, Zucker, Pfeffer, …).

## Lokal starten

Voraussetzung ist Node.js 20.20.2 oder neuer.

```bash
npm install
cp .env.example .env
npm run dev
```

Die Werte in `.env` werden ausschließlich vom Repository-Eigentümer gepflegt. Für persönliche OpenAI API Keys wird ein 32-Byte-Hauptschlüssel benötigt; ein passender Wert lässt sich mit `openssl rand -base64 32` erzeugen und als `APP_ENCRYPTION_KEY` eintragen.

## Benutzer administrieren

Die Benutzerverwaltung ist bewusst nur als Server-CLI verfügbar und verwendet die konfigurierte `DATABASE_PATH`:

```sh
npm run admin:users -- list
npm run admin:users -- reset-password <E-Mail-oder-ID>
npm run admin:users -- set-password <E-Mail-oder-ID> '<neues-Passwort>'
npm run admin:users -- delete <E-Mail-oder-ID>
```

Das Skript zeigt den verwendeten Datenbankpfad an. Vor dem unwiderruflichen Löschen sollte ein aktuelles Backup vorhanden sein und muss die exakte E-Mail-Adresse interaktiv eingegeben werden. Ohne interaktives Terminal ist `--confirm <exakte-E-Mail>` erforderlich. In einem gemeinsamen Haushalt bleiben Zettel, Items, Vorräte und Bilder erhalten; ihre technische Urheberschaft geht an ein verbleibendes Mitglied über. War die Person allein in ihrem Haushalt, werden der Haushalt und seine Daten vollständig gelöscht.

`reset-password` erzeugt einen vertraulichen Einmal-Link, der 30 Minuten gültig ist. Auf der verlinkten Seite vergibt der Benutzer selbst ein neues Passwort. Nach erfolgreicher Änderung werden alle bestehenden Sitzungen und weiteren Reset-Links des Kontos ungültig.

`set-password` setzt das Passwort unmittelbar auf dem Server. Das Passwort muss mindestens zwölf Zeichen lang sein und sollte im Terminal in einfache Anführungszeichen gesetzt werden. Der Wert kann in der Shell-History sichtbar bleiben. Auch dieser Befehl macht alle bestehenden Sitzungen und Reset-Links des Kontos ungültig.

Im Entwicklungsmodus verwendet die Rezeptanalyse bevorzugt `OPENAI_API_KEY` aus der lokalen Laufzeitumgebung. Fehlt er, gilt der persönliche Schlüssel des angemeldeten Benutzers. Die übrige App funktioniert ohne OpenAI Key.

## Prüfen

```bash
npm test                 # Node- und SQLite-Tests
npm run test:browser     # mobile Chromium- und WebKit-Flows
npm run lint             # Biome
npm run build            # Typprüfung und gehashter Client-Build
npm run icons:app        # App- und Browser-Icons aus public/icon.png erzeugen
npm run check            # komplette Prüfung
```

OpenAI wird in automatisierten Tests gefälscht; Tests benötigen weder Netzwerk noch echte Zugangsdaten.

## Produktkategorien pflegen

Ändert ein Benutzer die Kategorie eines Produkts, merkt sich die Anwendung die exakte Zuordnung
für den gesamten Haushalt. Bei einem neuen Eintrag gilt diese Zuordnung vor dem allgemeinen
Produktkatalog und der Schlüsselwort-Heuristik.

Der vollständige, wiederkehrende Ablauf vom Export auf dem VPS über den Dateitransfer und die
Konfliktprüfung bis zu Commit und Deployment steht in
[Produktwissen-Workflow.md](Produktwissen-Workflow.md).

Das bewusst korrigierte Produktwissen lässt sich auf dem produktiven Server ohne Schreibzugriff
auf die Datenbank exportieren:

```bash
npm run categories:export -- --database <datenbank.db> --output <export.json>
```

Stimmen Haushalte bei einem Produkt nicht überein, führt der Export die Kategorien als Konflikt
auf und übernimmt das Produkt nicht automatisch. Nach dem Transfer ins Entwicklungsverzeichnis
wird ein konfliktfreier Export in den versionierten Katalog übernommen:

```bash
npm run categories:import -- --input <export.json>
```

Der Import ergänzt ausschließlich neue Zuordnungen. Widerspricht eine Zuordnung dem bestehenden
Katalog, bricht er ohne Änderung ab. Anschließend muss `npm run check` ausgeführt werden.

## Produktion

Setze mindestens `APP_ENV=production`, eine HTTPS-`APP_ORIGIN`, `DATABASE_PATH`, `UPLOAD_DIRECTORY` und `APP_ENCRYPTION_KEY`. Für einen Betrieb unter einem Unterpfad wie `/zettel` setze zusätzlich `APP_BASE_PATH=/zettel`. Der Server erwartet HTTPS-Terminierung durch einen Reverse Proxy. `TRUST_PROXY=true` ist nur korrekt, wenn der Proxy eingehende `X-Forwarded-For`-Header zuverlässig ersetzt.

SQLite-Migrationen laufen beim Start. Sichere Datenbank und Upload-Verzeichnis gemeinsam und teste die Wiederherstellung. Der Service Worker hält die öffentliche App-Oberfläche für den Offline-Start vor. Authentifizierte API-Antworten bleiben `no-store`. Der letzte Zettelstand und ausstehende Häkchen liegen pro Browser und App-Pfad in IndexedDB.

## Warum nicht veröffentlicht?

Einerseits würde ich die App gerne veröffentlichen. Aber kostenlos geht es nicht: Die Rezepterkennung und der Voice Mode verwenden OpenAI-Modelle (Terra, Luna und Transcribe). Ein Einkauf kostet mich nur ein paar Cent, bei vielen Benutzern würde es aber zu teuer. Und kostenpflichtig? Daran glaube ich nicht. Als Alternative müsste jeder Benutzer einen eigenen OpenAI API Key erzeugen. Das halte ich nicht für etwas, das Nichtentwickler tun möchten.

Darum: nur hier auf GitHub.

## Produktbilder pflegen

Fehlende oder gemeldete Produktbilder werden auf dem VPS gesammelt. Export, manueller Transfer,
OpenAI-/FLUX-Generierung und direkte Übernahme sind im
[Product Image Studio](tools/product-image-studio/README.md#fehlende-bilder-aus-der-produktiven-app-bearbeiten) beschrieben.

```bash
npm run product-images:studio
```
