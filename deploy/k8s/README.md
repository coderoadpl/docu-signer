# Kontener i manifesty docu-signer

Workflow `release-image` publikuje obraz `linux/amd64` do GHCR i podaje pełne
`ghcr.io/coderoadpl/docu-signer@sha256:…` w podsumowaniu. Przed zastosowaniem
manifestów ustaw ten digest w `images` wybranego overlayu Kustomize, wskazując
jako `name` wartość `ghcr.io/coderoadpl/docu-signer`. Tag `unreleased` w bazie to
celowo niedziałająca wartość: sam render nie może uruchomić przypadkowego wydania.
Jeśli pakiet jest prywatny, klaster potrzebuje własnego `imagePullSecret`.

| Overlay | Dostęp | Dane |
| --- | --- | --- |
| `test-1` | Port-forward usługi `docu-signer`: `9471:80`; aplikacja pod `http://localhost:9471` | Osobna baza testowa na `postgres.postgres.svc.cluster.local:5432` oraz jednorazowy bucket `docu-signer-rehearsal` w SeaweedFS. Zastąpienie poda S3 usuwa obiekty testowe. |
| `staging-1` | HTTPS przez Traefik i issuer `letsencrypt`; namespace `docu-signer` zakłada administrator klastra | Osobna baza i bucket S3, bez danych ani poświadczeń produkcyjnych. |
| `backoffice-1` | HTTPS przez Traefik, issuer `letsencrypt-prod`, HSTS | Neon i bucket `docu-signer--files`; osobny backup bazy w Restic. |

Każdy overlay wymaga sekretu `docu-signer-env` z `DATABASE_URL`,
`BETTER_AUTH_SECRET`, `S3_ACCESS_KEY_ID` i `S3_SECRET_ACCESS_KEY`. Dla parytetu
produkcyjnego na `backoffice-1` dodaj też aktywne sekrety z obecnego środowiska:
`SEAL_CERT_PEM` i `SEAL_KEY_PEM` (lub `SEAL_P12_BASE64`/`SEAL_P12_PASSPHRASE`)
dla pieczęci PAdES oraz, jeśli są włączone, blok poczty (`SMTP_HOST`,
`SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` lub
`EMAIL_TRANSPORT=ses` + `AWS_REGION`, `AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY`, `MAIL_FROM`), `SENTRY_DSN` i `GOOGLE_CLIENT_ID` /
`GOOGLE_CLIENT_SECRET`. Brak `SEAL_*` lub poczty nie przerywa startu (aplikacja
pomija pieczęć i używa no-op portu e-mail), więc po przełączeniu zweryfikuj
`/api/config`, plakietkę pieczęci na podpisanym PDF-ie oraz wysyłkę linku
logowania, jeśli poczta jest włączona. Na `staging-1` dodaj też `S3_BUCKET`
oraz `S3_REGION` (i `S3_ENDPOINT`, jeśli używasz innego serwera niż AWS). Na
`test-1` adres PostgreSQL należy do `DATABASE_URL`, a SeaweedFS pobiera te same
testowe klucze S3 co aplikacja. Przy próbie logowania na świeżej bazie
inicjalizacja konta i powiązania domeny z tenantem jest osobnym krokiem:
migracje schematu nie wykonują operacji seed.

Kontener domyślnie wykonuje migracje przed uruchomieniem serwera
(`RUN_MIGRATIONS=false` wyłącza ten krok). Sonda startowa sprawdza Postgresa;
sondy cykliczne nie odpytują bazy. Domyślny `NetworkPolicy` wpuszcza ruch z
Traefika i wypuszcza DNS oraz zewnętrzne porty `443`, `465`, `587` i `5432` z
wykluczeniem CIDR klastra (`10.42.0.0/16`, `10.43.0.0/16`). Na `backoffice-1`
usługa Traefika działa z `externalTrafficPolicy: Cluster`, więc limitowanie
prób logowania i zaproszeń dzieli jedną pulę na węzeł (zaakceptowane przy 2
użytkownikach).

Backup `backoffice-1` wymaga zainicjalizowanego repozytorium Restic i sekretu
`docu-signer-backup-env` z `BACKUP_DATABASE_URL` (bezpośredni adres Postgresa,
nie pooler), `RESTIC_PASSWORD`, `AWS_ACCESS_KEY_ID` i `AWS_SECRET_ACCESS_KEY`
(kontener `restic` pobiera tylko klucze Restic/AWS, bez URL bazy). Przed
przejęciem roli głównej kopii trzeba podpiąć watchdog CronJoba (alert przy
błędzie) oraz zweryfikować osobne odtwarzanie bazy i obiektów S3 — ten CronJob
zapisuje bazę z plikiem SHA-256 i nie kopiuje samych obiektów S3.
