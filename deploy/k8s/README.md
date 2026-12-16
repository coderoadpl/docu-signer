# Kontener i manifesty docu-signer

Workflow `release-image` publikuje obraz `linux/amd64` do GHCR i podaje pełne
`ghcr.io/coderoadpl/docu-signer@sha256:…` w podsumowaniu. Tag `unreleased` w
bazie to celowo niedziałająca wartość: sam render bazy nie może uruchomić
przypadkowego wydania. Overlay `backoffice-1` przypina aktualny zweryfikowany
digest w `overlays/backoffice-1/kustomization.yaml`; przed zastosowaniem
`test-1` lub `staging-1` ustaw wybrany digest w sekcji `images` tego overlayu.
Jeśli pakiet jest prywatny, klaster potrzebuje własnego `imagePullSecret`;
automatyzacja poniżej wymaga publicznych pakietów GHCR (anonimowy pull).

| Overlay | Dostęp | Dane |
| --- | --- | --- |
| `test-1` | Port-forward usługi `docu-signer`: `9471:80`; aplikacja pod `http://localhost:9471` | Osobna baza testowa na `postgres.postgres.svc.cluster.local:5432` oraz jednorazowy bucket `docu-signer-rehearsal` w SeaweedFS. Zastąpienie poda S3 usuwa obiekty testowe. |
| `staging-1` | HTTPS przez Traefik i issuer `letsencrypt`; namespace `docu-signer` zakłada administrator klastra | Osobna baza i bucket S3, bez danych ani poświadczeń produkcyjnych. |
| `backoffice-1` | HTTPS przez Traefik, issuer `letsencrypt-prod`, HSTS | OVH Managed PG17 (port `35579`) i bucket `docu-signer--files`; nocny backup bazy i obiektów S3 w Restic oraz ZIP na Google Drive. |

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
sondy cykliczne nie odpytują bazy. Bazowy `Deployment` rezerwuje `128Mi` RAM
(zmierzony spoczynek na `test-1`: `107–118 MiB`) z limitem `640Mi` (pieczęć
PAdES pliku 19,66 MB + eksport ZIP osiągnęły `445,1 MiB` szczytu cgroup i
wywołały OOM przy `384Mi`). Domyślny `NetworkPolicy` wpuszcza ruch z Traefika i
wypuszcza DNS oraz zewnętrzne porty `443`, `465`, `587` i `5432` z wykluczeniem
CIDR klastra (`10.42.0.0/16`, `10.43.0.0/16`). Na `backoffice-1` usługa
Traefika działa z `externalTrafficPolicy: Cluster`, więc limitowanie prób
logowania i zaproszeń dzieli jedną pulę na węzeł (zaakceptowane przy 2
użytkownikach).

Backup `backoffice-1` wymaga zainicjalizowanego repozytorium Restic i sekretu
`docu-signer-backup-env` z `BACKUP_DATABASE_URL` (bezpośredni adres Postgresa,
nie pooler), `RESTIC_PASSWORD`, `AWS_ACCESS_KEY_ID` i `AWS_SECRET_ACCESS_KEY`.
Każdy kontener dostaje tylko potrzebne klucze (`dump-db`: URL bazy, `dump-s3`:
klucze AWS z odczytem `docu-signer--files`, `restic`: hasło Restic i klucze AWS
z zapisem `backoffice-1--backup/docu-signer/*`). Każda nocna migawka Restic
obejmuje bazę (`database.sql` + `database.sql.sha256`) oraz obiekty S3
(`blobs/**` + `blobs.sha256`).

`Dockerfile.backup` definiuje osobny obraz `ghcr.io/coderoadpl/docu-signer-backup`
z klientem PostgreSQL 17 i narzędziami ZIP dla dodatkowej, nocnej kopii ZIP
na Google Drive (`02:37 Europe/Warsaw`). Manifest
`overlays/backoffice-1/cronjob-backup-gdrive.yaml` jest włączony w overlayu
`backoffice-1` z przypiętym digestem obrazu, wymaga
`Secret/docu-signer-backup-gdrive-env` z `GOOGLE_SERVICE_ACCOUNT_JSON` i używa
ponownie URL-a bazy oraz kluczy S3 z odczytem `docu-signer--files`
z `docu-signer-backup-env`. Zewnętrzny watchdog świeżości obu zadań CronJob
(`backup-watch` w repo `fleet`) monitoruje `backoffice-1` co 2 godziny i przy
błędzie lub opóźnieniu > 26 h wysyła krytyczny alert przez `fleet-sms-relay`
(Beeper + SMS przez AWS).

## Automatyczne wdrożenia na backoffice-1

Uprawniony operator instaluje automat jednorazowo:

```bash
kubectl apply -k deploy/k8s/overlays/backoffice-1
```

`CronJob/docu-signer-autodeploy` uruchamia krótki proces Node co trzy minuty;
między przebiegami nie utrzymuje procesu ani rezerwacji RAM poda. Po akceptacji
właściciela, zielonych `check`/`smoke`/`e2e`/`ai-review` i merge do `main`,
`release-image` publikuje tagi `main` aplikacji i backupu. Automat odczytuje ich
niezmienne digests z publicznego GHCR, przypina obraz kontenera `app` w
`Deployment/docu-signer`, czeka na gotowość nowej generacji, a następnie
aktualizuje tylko obraz `backup-gdrive` w `CronJob/docu-signer-backup-gdrive`.
Nie wymaga kolejnych ręcznych wywołań `kubectl` ani tokenu GitHub.

Dedykowany ServiceAccount ma wyłącznie `get` i `patch` tych dwóch nazwanych
zasobów w namespace `docu-signer`; nie ma dostępu do Secretów, ConfigMap ani
Podów przez API. Połączenie z API używa tokenu ServiceAccount i weryfikacji
certyfikatu przez CA klastra. NetworkPolicy blokuje ingress i dopuszcza DNS,
API klastra oraz publiczne HTTPS. Sam skrypt jest montowany z generowanej
ConfigMap `docu-signer-autodeploy-script`, bez dodatkowego obrazu czy kontrolera.

Błąd lub przekroczenie 180 s oczekiwania na rollout przywraca poprzedni obraz
i zapisuje `docu-signer.coderoad.pl/failed-app-digest` na Deploymencie. Job kończy
się błędem widocznym w historii; kolejne przebiegi pomijają ten sam wadliwy
digest, aby nie restartować jedynej repliki co trzy minuty. Nowy digest umożliwia
kolejną próbę. Automat nie czeka na gotowość przywróconego obrazu i nie cofa
migracji ani danych — starszy obraz musi pozostać zgodny ze schematem.

Po wdrożeniu sprawdź `/api/health`, zgodność SHA i zdalny smoke według
[runbooka promocji](../../docs/deploy-promotion.md). Ręczny rollback zacznij od
zawieszenia CronJobu (`spec.suspend: true`); inaczej następny przebieg ponownie
przypnie bieżący `main`. Ponowne zastosowanie overlayu również przywraca digests
zapisane w jego `images`; po odwieszeniu automat znów uzgodni je z `main`.
