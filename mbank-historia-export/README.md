# mBank – eksport historii transakcji (JSON/CSV)

Skrypt do Tampermonkey, który na stronie **Historia transakcji** mBanku dodaje przycisk **„eksportuj”** obok **„wyczyść filtry”**. Eksport obejmuje transakcje z aktualnie ustawionych filtrów (okres, typ operacji, typ funduszu, zarządzający itd.) i zapisuje je do pliku **JSON** lub **CSV**.

![Przycisk „eksportuj” obok „wyczyść filtry”](screenshot-export-button.png)

## Co robi

- Monitoruje zapytania sieciowe strony (`fetch` / `XMLHttpRequest`) i zapamiętuje **ostatni request listy transakcji** wraz z parametrami filtrów (m.in. `dateFrom`, `dateTo`).
- Po kliknięciu **„eksportuj”** pobiera wszystkie strony listy operacji (paginacja po `nextCursor`), a następnie szczegóły każdej transakcji.
- Pokazuje panel z postępem i pozwala pobrać dane w formacie:
  - **JSON** – transakcje z listy + pełne szczegóły z API,
  - **CSV** – płaski plik (`;`, UTF-8 z BOM, daty `YYYY-MM-DD`) z kolumnami m.in. `id`, `type`, `valuationDate`, `value`, `sourceFund.*`, `destinationFund.*` oraz wyliczonym `pricePerUnit`.
- Nie przeładowuje strony, nie zmienia filtrów i nie klika wierszy. Przycisk jest automatycznie dodawany ponownie po przerysowaniu filtrów przez Reacta.

## Z czego korzysta

- **Tampermonkey** – menedżer skryptów użytkownika w przeglądarce.
- **Strona mBanku**: `https://online.mbank.pl/investment-funds/history`
- **API mBanku** (wywoływane w kontekście zalogowanej strony, z sesją użytkownika):
  - lista operacji: `GET /api/investmentfunds/v2/history/operations?...`
  - szczegóły operacji: `GET /api/investmentfunds/v2/history/operations/{id}`
- Żadne dane nie są wysyłane na zewnętrzne serwery – pliki generowane są lokalnie w przeglądarce.

## Instalacja

1. Zainstaluj rozszerzenie **Tampermonkey** (Edge / Chrome / Firefox).
2. Dodaj skrypt `mbank-historia-export.user.js`:
   - najprościej: przeciągnij plik do okna przeglądarki lub otwórz go i skopiuj całą zawartość,
   - w Tampermonkey wybierz **Dodaj nowy skrypt**, wklej zawartość i zapisz (`Ctrl+S`).
3. Zaloguj się do mBanku i wejdź na:
   ```
   https://online.mbank.pl/investment-funds/history
   ```

### Dostęp Tampermonkey do strony (Edge / Chrome)

Domyślnie rozszerzenie może mieć ustawiony dostęp **„Zezwalaj tylko po kliknięciu”**. Wtedy skrypt nie uruchamia się sam: po wejściu na stronę historii trzeba kliknąć ikonę Tampermonkey, zezwolić na działanie na tej stronie i **przeładować stronę**.

Aby skrypt uruchamiał się automatycznie bez klikania i bez ręcznego przeładowania, ustaw dostęp rozszerzenia na **„Dozwolone w witrynie online.mbank.pl”** lub **„Dozwolone we wszystkich witrynach”** (ikona Tampermonkey → menu → dostęp do witryny):

![Ustawienie dostępu Tampermonkey do witryny](screenshot-tampermonkey-site-access.png)

Przy automatycznym dostępie skrypt startuje sam przy wejściu na stronę historii. Po pierwszej instalacji skryptu lub zmianie tego ustawienia odśwież stronę jeszcze raz.

## Użycie

1. Ustaw filtry na stronie historii transakcji i poczekaj, aż lista się przeładuje.
2. Kliknij **„eksportuj”** obok **„wyczyść filtry”**.
3. W panelu wybierz **Pobierz JSON** i/lub **Pobierz CSV**.

Panel pokazuje zakres i filtry odczytane z ostatniego zapytania listy. Jeśli zmienisz filtry, poczekaj na przeładowanie listy przed kliknięciem eksportu.

## Uwagi

- Skrypt jest ładowany na stronach `https://online.mbank.pl/*`, żeby działał również przy nawigacji SPA (bez przeładowania strony). Przycisk **„eksportuj”** i panel eksportu pojawiają się tylko na stronie historii transakcji.
- Przejście z innej podstrony mBanku do historii transakcji bez przeładowania strony nie wymaga już odświeżania — skrypt startuje wcześniej i przechwytuje zapytanie listy.
- Po pierwszej instalacji skryptu nadal trzeba raz odświeżyć stronę, żeby Tampermonkey wstrzyknął skrypt do już otwartej karty.
- Eksport pobiera dane z sesji użytkownika – nie wymaga podawania hasła ani loginu w skrypcie.
