# Gasttoegang: inloggen, vouchers, betalingen en Facebook

[English](../en/guest-access.md) · **Nederlands**

Bij **Captive portals → Toegang & inloggen** kies je hoe gasten online komen. Zet één of meer manieren aan; bij meer dan één zien gasten tabbladen op het portaal.

| Manier | Wat de gast doet | Wat jij krijgt |
| --- | --- | --- |
| **Gratis met één tik** | Gaat akkoord met de voorwaarden en tikt op *Verbinden*. | Apparaat en tijdstip van het bezoek. |
| **Registreren met e-mail** | Vult een e-mailadres in, en eventueel naam en telefoonnummer. | Contactgegevens bij **Gasten** (CSV-export). |
| **Vouchercode** | Typt een code die je hebt uitgedeeld. | Controle over wie online komt en hoe lang. |
| **Betalen voor toegang** | Kiest een pakket en betaalt met Mollie of Stripe. | Het geld, direct op je eigen rekening. |
| **Sms-code** | Typt een mobiel nummer en de code uit de sms. | Een bevestigd telefoonnummer. Zie [Sms en sociale login](sms-en-sociale-login.md). |
| **Kamernummer en achternaam** | Typt kamernummer en achternaam. | Hotelgasten online tot vertrek. Zie [Hotellogin](hotellogin.md). |
| **Toegang vragen** | Geeft een naam en wacht tot iemand die jij kiest per e-mail goedkeurt of afwijst. | Zeggenschap over elk nieuw apparaat. Zie [Toegang vragen](#toegang-vragen). |
| **Doorgaan met Facebook** | Logt in met Facebook. | Naam en e-mailadres van Facebook. |
| **Doorgaan met Google, Apple of Microsoft** | Logt in met dat account. | Naam en e-mailadres. Zie [Sms en sociale login](sms-en-sociale-login.md). |

Op dezelfde pagina stel je de voorwaarden in (per taal), of akkoord gaan verplicht is, de standaardtijd online, data- en snelheidslimieten en de pagina waar gasten daarna naartoe gaan.

## Registreren met e-mail

- **Naam** en **Telefoonnummer** kunnen elk *niet vragen*, *optioneel* of *verplicht* zijn.
- **Toestemming vragen voor nieuws en aanbiedingen** voegt een apart, niet aangevinkt vakje toe. Alleen gasten die het aanvinken hebben *opt-in* in de gastenlijst; gebruik alleen die voor marketing.
- **Welkomstmail sturen** stuurt de e-mail *Welkom voor gasten*; die pas je aan bij **Gast-e-mails**.
- **E-mailadres laten bevestigen** controleert of het adres echt bestaat. De gast is even online (standaard 10 minuten, 2 tot 60) en krijgt de e-mail *E-mailadres bevestigen*. De toegang loopt door met je normale limieten zodra de gast op **Bevestigen** klikt op de pagina die de link opent; zonder bevestiging stopt de toegang als de korte tijd om is. Een apparaat krijgt één korte periode per dag: opnieuw aanmelden (met een ander adres of na opnieuw verbinden) geeft alleen de resterende tijd, dus de tijdslimiet is niet te omzeilen. Een apparaat dat hetzelfde adres in de afgelopen 30 dagen bevestigde, krijgt de vraag niet opnieuw. Bevestigingsmails zijn beperkt tot 3 per gastpagina en 6 per apparaat per uur, en gaan pas de deur uit als het apparaat op je netwerk is gevonden. De nieuwsbrief-opt-in en de welkomstmail tellen pas na bevestiging. In de gastenlijst staan zulke gasten op *Wacht op bevestiging* tot ze bevestigen.

## Een gast vinden bij een apparaat (MAC-adres)

Zie je in het UniFi-dashboard een apparaat met misbruik of buitensporig veel verkeer? Kopieer het MAC-adres en plak het in het zoekveld bovenaan **Gasten** (met `/` spring je erheen). Er wordt gezocht in alle opgeslagen sessies, niet alleen de laatste, op:

- het MAC-adres van het apparaat in elke notatie (`AA:BB:CC:DD:EE:FF`, `aa-bb-cc-dd-ee-ff`, `aabb.ccdd.eeff`) of een stuk van minstens 4 tekens, zoals de laatste helft;
- de naam, het e-mailadres en het telefoonnummer dat de gast invulde.

Verfijn op status (online, wacht op bevestiging, niet afgerond, mislukt, verlopen) en aankomstdatum. De zoekopdracht staat in het paginaadres, dus je kunt hem bewaren of delen. **CSV exporteren** downloadt alle resultaten (alleen voor klantbeheerders). Via de API: `GET /api/guests?q=…&status=…&from=…&to=…`.

> UniFi zelf wordt niet bijgewerkt: de officiële UniFi Network API (die het portaal gebruikt, ook via Site Manager) kan de naam of notitie van een apparaat niet wijzigen. De zoekfunctie hierboven is de weg van apparaat naar gast.

## Toegang vragen

De gast vraagt om toegang en mensen die jij kiest beslissen per e-mail. Handig voor een privénetwerk waar je elk apparaat wilt kennen.

**Instellen**, bij **Toegang & inloggen**:

1. Zet **Toegang vragen** aan.
2. Vul bij **Beheerders die beslissen** één e-mailadres per regel in (hoogstens 20).
3. Kies of je **Goedgekeurde apparaten onthouden** wilt (zie hieronder) en klik op **Opslaan**.

De verzoeken gaan via de uitgaande mail van het platform, dus [SMTP](smtp.md) moet ingesteld zijn. Zolang er geen beheerder is of de mail niet werkt, zien gasten *Toegang vragen* niet.

**Wat er gebeurt:**

1. De gast vult een naam in, en eventueel een e-mailadres en een bericht, en tikt op *Toegang vragen*.
2. Iedere beheerder krijgt de e-mail *Toegangsverzoek (beheerders)* met de naam, het bericht, het netwerk en het apparaat, en een eigen link. Deze e-mail pas je aan bij **Gast-e-mails**.
3. De gast ziet een wachtpagina die elke paar seconden zelf controleert.
4. De beheerder opent de link en klikt op **Goedkeuren** of **Afwijzen**. Alleen de link openen beslist niets, dus mailscanners die links volgen kunnen geen verzoek goedkeuren. De eerste beslissing telt; de andere beheerders zien wie er besliste.
5. **Goedgekeurd**: het apparaat gaat online voor de standaardtijd online, met de limieten van het portaal. **Afgewezen**: de gast krijgt dat te zien.

Een verzoek waarover binnen 24 uur niemand beslist, verloopt; de gast kan het dan opnieuw vragen.

**Goedgekeurde apparaten onthouden**

- **Aan** (standaard): een goedgekeurd apparaat komt bij latere bezoeken vanzelf binnen, zonder opnieuw te vragen, totdat je de goedkeuring intrekt.
- **Uit**: de gast vraagt het elk bezoek opnieuw.

**Verzoeken beheren**

De lijst **Verzoeken om toegang** op dezelfde pagina toont elk verzoek met de status en wie besliste. Het laatste verzoek van een apparaat bepaalt wat ermee gebeurt.

| Knop | Effect |
| --- | --- |
| **Goedkeuren** / **Afwijzen** | Beslist over een wachtend verzoek, net als de link in de e-mail. |
| **Intrekken** | Beëindigt de onthouden goedkeuring. Het apparaat houdt zijn huidige toegang tot die afloopt en moet daarna opnieuw vragen. |
| **Deblokkeren** | Heft een afwijzing op, zodat het apparaat opnieuw kan vragen. |

Een afgewezen apparaat ziet geen manier om te verbinden, met welke inlogmethode ook, totdat je het deblokkeert.

**Goed om te weten**

- Een gast verwijderen in UniFi (bijvoorbeeld in Hotspot Manager) beëindigt de huidige toegang, maar met *Goedgekeurde apparaten onthouden* aan laat het portaal het apparaat bij het volgende bezoek meteen weer binnen. Wil je een apparaat buiten houden, gebruik dan hier **Intrekken** of **Afwijzen**.
- Voor een harde blokkade, los van het portaal: open de client in UniFi Network en kies **Block**. UniFi weigert het apparaat dan al op wifiniveau; dat maak je ook in UniFi weer ongedaan.
- Telefoons gebruiken vaak per wifinetwerk een ander willekeurig apparaatadres (MAC), en sommige wisselen het na een tijd. Een apparaat met een nieuw adres telt als nieuw apparaat en moet opnieuw vragen.
- Of het inlogvenster van de telefoon na goedkeuring vanzelf sluit, bepaalt de telefoon. De gast kan het sluiten zodra die ziet dat hij verbonden is.

## Vouchers

Open **Captive portals → Vouchers** en klik op **Vouchers aanmaken**:

1. Kies hoeveel codes, een naam voor de reeks (bijvoorbeeld *Receptie oktober*), de tijd online per code en hoe vaak een code gebruikt mag worden.
2. Geef de codes eventueel een vervaldatum en eigen data- en snelheidslimieten.
3. Klik op **Printen** voor een vel met kaartjes om uit te knippen en uit te delen.

Codes hebben 8 tekens zonder tekens die op elkaar lijken (geen 0/O of 1/I). Gasten mogen ze in kleine letters typen, met of zonder streepje. Een code die op, ingetrokken of verlopen is, wordt geweigerd met een duidelijke melding.

## Betaalde toegang (Mollie of Stripe)

Gasten betalen jou rechtstreeks; het platform houdt nooit geld vast. Bij **Captive portals → Betalingen**:

1. **Betaalprovider**: kies Mollie of Stripe en plak je API-sleutel.
   - **Mollie**: Dashboard → Developers → API-keys. Gebruik eerst een `test_`-sleutel. Het webhook-adres wordt automatisch ingesteld.
   - **Stripe**: Developers → API keys (geheime sleutel `sk_…`). Voeg daarna in Stripe een webhook toe voor het event `checkout.session.completed` met het adres dat op het scherm staat, en plak het signing secret (`whsec_…`).
2. Klik op **Verbinding testen**.
3. **Pakketten**: maak één of meer pakketten, bijvoorbeeld *Dagpas, € 4,95, 1 dag*. Een pakket kan eigen data- en snelheidslimieten hebben.
4. Zet **Betalen voor toegang** aan bij **Toegang & inloggen**.

**Transacties** toont elke betaling met de status en de totalen van deze maand.

### Tijd om te betalen

Een gast die wil betalen is nog niet online, dus de betaalpagina en de bankapp kunnen niet laden. Daarom krijgt de gast eerst kort, langzaam internet (2 Mbit/s) om de betaling af te ronden:

1. De gast kiest een pakket en tikt op *Betalen*.
2. De gast krijgt het ingestelde aantal minuten internet om te betalen.
3. Zodra de betaling bevestigd is, krijgt de gast het volledige pakket.

Je stelt deze tijd zelf in bij **Betalingen → Betaalprovider → Tijd om te betalen** (0 tot 30 minuten, standaard 10). Tien minuten is lang genoeg voor iDEAL en bankapps en kort genoeg om misbruik te voorkomen. Betaalt de gast niet, dan stopt de toegang gewoon.

Met de tijd op **0** kunnen gasten alleen de hosts bereiken die je in UniFi pre-autorisatie toestaat (zie hieronder), en dat gaat met bankapps vaak mis. We raden aan een paar minuten te houden.

## Inloggen met Facebook

Gasten loggen in met hun Facebook-account. Je gebruikt je **eigen** Facebook-app, zodat het Facebook-scherm jouw bedrijfsnaam toont.

1. Ga naar [developers.facebook.com](https://developers.facebook.com), maak een app van het type *Consumer* (of *Gebruikers verifiëren en gegevens opvragen*) en voeg het product **Facebook Login** toe.
2. Plak bij **Facebook Login → Instellingen → Geldige OAuth-omleidings-URI's** het adres dat bij **Toegang & inloggen → Inloggen met Facebook** staat. Dat gebruikt je eigen portaal-hostnaam zodra die actief is, dus voeg eerst je hostnaam toe.
3. Kopieer de **App-ID** en het **App-geheim** uit **App-instellingen → Basis**, plak ze op het platform en klik op **Testen**.
4. Zet de Facebook-app op *Live* (Facebook vraagt om een link naar een privacybeleid; gebruik je website).

Net als betalen heeft inloggen met Facebook internet nodig voordat de gast verbonden is. **Tijd om in te loggen** (0 tot 15 minuten, standaard 5) geeft de gast traag internet om in te loggen. De gast krijgt pas volledige toegang als Facebook de login bevestigt.

Let op: sommige telefoons openen het portaal in een klein "captive portal"-venster. Inloggen met Facebook werkt daar meestal; loopt een gast vast, dan kan die het portaal in de gewone browser openen.

## UniFi pre-autorisatie

Hosts in de pre-autorisatielijst van je Hotspot zijn bereikbaar voordat een gast verbonden is. Naast het IP-adres van het platform en je portaal-hostnaam (zie [UniFi-console koppelen](unifi-koppelen.md)) kun je toevoegen:

| Voor | Hosts |
| --- | --- |
| Mollie | `mollie.com`, `*.mollie.com`, `*.mollie.nl`, `ideal.nl`, `*.ideal.nl` |
| Stripe | `stripe.com`, `*.stripe.com`, `*.stripe.network`, `stripecdn.com`, `*.stripecdn.com` |
| Facebook | `facebook.com`, `*.facebook.com`, `*.fbcdn.net`, `*.facebook.net` |
| Google | `accounts.google.com`, `*.gstatic.com`, `oauth2.googleapis.com`, `fonts.googleapis.com`, `accounts.youtube.com` |
| Apple | `appleid.apple.com`, `idmsa.apple.com`, `*.apple.com`, `*.cdn-apple.com` |
| Microsoft | `login.microsoftonline.com`, `login.live.com`, `account.live.com`, `*.msauth.net`, `*.msftauth.net` |

Dit is optioneel als *tijd om te betalen* en *tijd om in te loggen* aan staan.

Designed by [RHIS](https://rhis.nl).
