# Publikacja wydania na własnym klastrze

Produkcja <https://docu-signer.coderoad.pl> działa na `backoffice-1` k3s,
z AWS S3 (`eu-central-1`) oraz OVH Managed PostgreSQL 17. Obraz Node obsługuje
API i SPA z jednego originu. Vercel hosting, Vercel Blob i Vercel Previews są
wycofane; projekt i magazyn Blob są usunięte. Nie stanowią ścieżki rollbacku.

## Brama zatwierdzania

Gałęzie przechodzą przez `feature → staging → main`. Nie ma gałęzi
`production`. Na `staging` wymagane są zielone `check`, `smoke` i `e2e`;
promocja `staging → main` wymaga również `ai-review` i aktualnej akceptacji
właściciela. Rulesety `protect-main-history` i `require-gates` blokują obejścia,
usunięcia oraz force-push. Nowy push unieważnia wcześniejszą akceptację.

Agent może przygotować PR i wykonać merge dopiero po akceptacji właściciela
oraz czterech zielonych bramkach. Akceptacja nie może być zastąpiona oceną
samego agenta. Pełne rozstrzygnięcia są w
[owner-rulings.md](owner-rulings.md), a różnice względem upstreamu w
[FOUNDATION.md](../FOUNDATION.md).

## Obraz i wdrożenie

1. Odczytaj SHA obecnego wydania z `/api/health`. Porównaj zmianę z wersją
   przeznaczoną do wydania, sprawdź migracje i aktualność niezależnych kopii.
   Przed zmianą schematu przygotuj sprawdzalny punkt odtworzenia bazy.
2. Zatwierdź i scal PR do `main` przez powyższą bramę.
3. Workflow `release-image` publikuje obrazy aplikacji i backupu do GHCR pod
   tagami `main`. Zapisz SHA źródła i digests z jego wyniku.
4. Po jednorazowym `kubectl apply -k deploy/k8s/overlays/backoffice-1` przez
   uprawnionego operatora CronJob `docu-signer-autodeploy` co trzy minuty
   rozwiązuje tagi `main` do niezmiennych digestów i aktualizuje aplikację oraz
   obraz zadania Google Drive. Kolejne zatwierdzone merge nie wymagają ręcznego
   `kubectl`. RBAC ogranicza odczyt i patch do tych dwóch zasobów, bez dostępu
   do Secretów. Ten runbook nie przyznaje agentowi dostępu do produkcji;
   sekrety pozostają poza repozytorium i obrazem.
5. Sprawdź rollout, gotowość, `/api/health` i zgodność `sha` z wydanym commitem.
   Uruchom `post-deploy-smoke` z `expected_sha` równym pełnemu SHA źródła obrazu.
   Zweryfikuj logowanie, podgląd i pobieranie dokumentów; jeśli włączone są
   pieczęć lub poczta, sprawdź również ich działanie.

Kontener domyślnie wykonuje migracje przed startem; `RUN_MIGRATIONS=false`
wyłącza ten krok. Migracje nie zastępują osobnej inicjalizacji pierwszego
konta i powiązania domeny z tenantem.

## Zdalny smoke

Workflow [post-deploy-smoke](../.github/workflows/post-deploy-smoke.yml)
działa codziennie o `07:17 UTC` i na ręczne `workflow_dispatch`, zawsze dla
`https://docu-signer.coderoad.pl`.

- `expected_sha` jest opcjonalny. Podany pełny SHA musi należeć do `origin/main`,
  a zdrowie produkcji musi potwierdzić dokładnie ten commit.
- Pusty `expected_sha` pomija porównanie SHA, ale nie kontrolę zdrowia,
  nagłówków i publicznej, niezalogowanej powierzchni.
- `SMOKE_EMAIL` i `SMOKE_PASSWORD` włączają pełny przebieg z kontem canary
  oraz próbę logowania w Chromium. Bez nich workflow jawnie ostrzega, że
  logowanie przeglądarkowe nie zostało sprawdzone.
- `SMOKE_TENANT` wybiera tenant canary, a `SMOKE_TOTP_SECRET` obsługuje 2FA
  w próbie przeglądarkowej, jeśli konto jej wymaga.

Codzienny przebieg bez SHA nie jest dowodem wdrożenia konkretnego wydania.
Takim dowodem jest zgodność SHA w przebiegu z jawnie podanym `expected_sha`.

## Rollback i odtworzenie

CronJob czeka do 180 s na gotowość nowej generacji Deploymentu. Błąd lub timeout
powoduje przywrócenie poprzedniego obrazu, zapis adnotacji
`docu-signer.coderoad.pl/failed-app-digest` i błąd Jobu. Ten sam wadliwy digest
nie jest ponawiany; nowy digest odblokowuje próbę. Przywrócenie obrazu nie jest
potwierdzeniem gotowości rollbacku — sprawdź stan Deploymentu i logi Jobu.
Poprzedni sprawdzony digest pozostaje też punktem wyjścia do ręcznego cofnięcia
kodu przez uprawnionego operatora. Aby utrzymać ręczny rollback, najpierw zawieś
`CronJob/docu-signer-autodeploy` (`spec.suspend: true`); inaczej kolejny przebieg
ponownie zastosuje aktualny `main`. Starszy kod musi być zgodny z aktualnym schematem.
Cofnięcie schematu lub danych jest osobną operacją odtworzenia z kopii, nie
skutkiem uruchomienia starszego kontenera. Zmiany w repozytorium przechodzą
przez tę samą bramę akceptacji.

Kopie nocne to `docu-signer-backup` (Restic S3) oraz
`docu-signer-backup-gdrive` (Google Drive ZIP). Sprawdź ich świeżość i sumy
kontrolne zgodnie z [runbookiem backupu](backup.md), a po rollbacku ponownie
sprawdź SHA, smoke i operacje na plikach. Nie przywracaj zapisów przed
potwierdzeniem integralności bazy oraz obiektów S3.
