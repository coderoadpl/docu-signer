# Nocne kopie zapasowe

Produkcja działa jako samodzielnie hostowany kontener Node na Kubernetes,
z magazynem obiektów zgodnym z S3 i PostgreSQL 17. Dwa nocne zadania tworzą
niezależne kopie:

- Zrzut PostgreSQL i obiekty S3 w repozytorium Restic S3.
- Pełny ZIP PostgreSQL + S3 na Google Drive, tworzony przez `scripts/backup.ts`
  w obrazie `Dockerfile.backup` z klientem PG17, bez uruchamiania serwera aplikacji.

Manifesty Kubernetes, CronJoby, harmonogramy, przypięte obrazy i konfiguracja
operatora są utrzymywane w osobnym prywatnym repozytorium infrastruktury
`coderoadpl/docu-signer--backup`. Ten publiczny runbook opisuje format kopii,
wymagane uprawnienia i kontrole odtworzenia. Vercel hosting, Vercel Blob
i Previews są wycofane; projekt i magazyn Blob są usunięte.

## Konfiguracja i nadzór

Sekrety są dostarczane przez operatora poza repozytorium i obrazem. Kontenery
otrzymują tylko potrzebne uprawnienia: zrzut bazy — `BACKUP_DATABASE_URL`,
pobieranie obiektów — odczyt źródłowego bucketu S3, Restic — zapis do osobnego
repozytorium kopii i jego `RESTIC_PASSWORD`.

Google Drive wymaga dodatkowo `GOOGLE_SERVICE_ACCOUNT_JSON`; folder wskazuje
`GOOGLE_DRIVE_FOLDER_ID`. Tożsamość usługi musi mieć dostęp do folderu
w dedykowanym Shared Drive. Harmonogram, nazwy zasobów, konfiguracja sekretów
oraz monitorowanie błędów i opóźnień są opisane w prywatnym repozytorium
infrastruktury. Udany backup nie zastępuje okresowego testu odtworzenia.

Skrypt ZIP preferuje `BACKUP_DATABASE_URL`, z zachowanym aliasem
`NEON_DATABASE_URL_UNPOOLED` dla zgodności. URL musi być bezpośrednim adresem
PostgreSQL (`postgres://` lub `postgresql://`), nie poolerem.
`BACKUP_STORAGE_DRIVER` przyjmuje wyłącznie `s3` i domyślnie wybiera `s3`.
Wymagane są `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID` i `S3_SECRET_ACCESS_KEY`;
`S3_ENDPOINT` oraz `S3_FORCE_PATH_STYLE` są opcjonalne dla magazynów zgodnych z S3.
Tożsamość backupu wymaga `s3:ListBucket` i `s3:GetObject`. Tożsamość aplikacji
potrzebuje dodatkowo `s3:PutObject` i `s3:DeleteObject`.

## ZIP na Google Drive

Skrypt pobiera najnowszy poprawny ZIP jako lokalną kopię poprzedniego stanu,
a z S3 pobiera tylko nowe lub zmienione obiekty. Bez poprawnego poprzedniego
ZIP-a wykonuje pełne pobranie i informuje o tym w logu. Każdy nowy ZIP jest
samodzielną kopią; przywracanie nie wymaga wcześniejszych archiwów.

- `database.sql`: `pg_dump --format=plain --no-owner --no-acl --exclude-schema=neon_auth`.
  Wykluczenie schematu `neon_auth` pozostaje zgodnością z dawnymi źródłami;
  aplikacja go nie zapisuje.
- `blobs/<pathname>`: obiekty pod oryginalnymi kluczami logicznymi.
- `blobs-manifest.json`: klucz, ETag, rozmiar, typ treści i SHA-256 każdego obiektu.
- `INDEX.txt`: powiązanie dokumentów z plikami oraz sekcja `ORPHANS`.
- `backup.json`: metadane formatu, źródła i pobranych bajtów.
- `SHA256SUMS`: sumy kontrolne pozostałych plików.
- `RESTORE.txt`: lista kontrolna odtworzenia.

Skrypt weryfikuje zapis w Drive, zanim przeniesie stare kopie do Kosza.
Retencja ZIP zachowuje siedem różnych dni i po jednej kopii z czterech
ostatnich tygodni UTC, preferując niedzielę. Retencję Restic określa osobno
konfiguracja zadania w prywatnym repozytorium infrastruktury.

Plik `docu-signer-backup-transfer-ledger.json` w folderze Drive rezerwuje
planowane bajty przed pobraniem obiektów. Nieudana próba również zużywa
rezerwację; nie edytuj ani nie usuwaj licznika w trakcie miesiąca.
`BACKUP_BLOB_MONTHLY_DOWNLOAD_LIMIT_BYTES` domyślnie ogranicza pobrania do
5 GB, a `BACKUP_DATABASE_DAILY_MAX_BYTES` do 100 MB. Nazwy pozostają zgodne
z istniejącą konfiguracją; nie są limitami dawnego dostawcy. Po przekroczeniu
progu sprawdź log i świadomie dostosuj harmonogram lub limit do rzeczywistego
ruchu oraz wielkości danych.

## Odtworzenie ZIP-a

1. Wyłącz zapisy aplikacji. Pobierz i rozpakuj wybrany ZIP. W jego katalogu
   uruchom `sha256sum --check SHA256SUMS`; sprawdź kompletność manifestu,
   rozmiary i SHA-256 obiektów. Przy rozbieżności przerwij odtwarzanie.
2. Utwórz pustą bazę PostgreSQL 17 lub nowszą i odtwórz zrzut:

   ```bash
   psql "$TARGET_DATABASE_URL_UNPOOLED" -v ON_ERROR_STOP=1 -f database.sql
   ```

3. Utwórz pusty, prywatny bucket S3. Dla każdej pozycji manifestu prześlij
   `blobs/<pathname>` pod dokładnie ten sam klucz z zapisanym `contentType`.
   Użyj narzędzia S3 obsługującego jawne klucze i typy treści; skrypt dawnego
   transferu między dostawcami nie jest już częścią repozytorium. Nie nadpisuj
   ani nie czyść niepustego magazynu bez osobnego planu i kopii bezpieczeństwa.
4. Pobierz odtworzone obiekty i porównaj rozmiary, typy treści oraz SHA-256
   z manifestem. Sprawdź każdy `document_files.storage_key` w bazie oraz
   wszystkie pozycje `ORPHANS`. `INDEX.txt` pomaga rozpoznać dokumenty.
5. Ustaw nowe połączenie bazy i poświadczenia S3 w sekretach wdrożenia.
   Wdróż zatwierdzony obraz, sprawdź logowanie, listę dokumentów, podgląd
   i pobieranie plików. Dopiero po tych kontrolach przywróć zapisy.

Zmiana bucketu lub hosta nie wymaga przepisywania `document_files.storage_key`:
baza zapisuje klucze logiczne, nie adresy dostawcy. Odtworzenie Restic zaczyna
się od odtworzenia wybranej migawki do osobnego katalogu i sprawdzenia
`database.sql.sha256` oraz `blobs.sha256`, następnie wymaga tych samych kontroli
bazy, kluczy i działania aplikacji.
