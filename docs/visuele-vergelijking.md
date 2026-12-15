# Visuele vergelijking: BeamCtl Android en BeamCtl-web

BeamCtl-web neemt bewust veel van de visuele taal van BeamCtl Android over, maar is geen pixel-perfecte webkopie. De grootste verschillen zitten in de schermindeling, de schaal/responsiviteit en de onderdelen die in de lichtere webversie ontbreken.

## Vergelijkingsbasis

Deze inventaris vergelijkt de huidige webimplementatie (`index.html`, `styles.css`, `src/material-theme.css` en `app.js`) met de Android-app op de `main`-branch van [PHYPLUS-light-controller](https://github.com/dev-mindz/PHYPLUS-light-controller). De Android-repository bevat demo-screenshots van onder meer [hoofdscherm](https://github.com/dev-mindz/PHYPLUS-light-controller/blob/main/docs/screenshots/main.png), [effecten](https://github.com/dev-mindz/PHYPLUS-light-controller/blob/main/docs/screenshots/effects.png), [lampen instellen](https://github.com/dev-mindz/PHYPLUS-light-controller/blob/main/docs/screenshots/connect.png), [pads](https://github.com/dev-mindz/PHYPLUS-light-controller/blob/main/docs/screenshots/pads.png), [muziekmodus](https://github.com/dev-mindz/PHYPLUS-light-controller/blob/main/docs/screenshots/music.png) en [Morse](https://github.com/dev-mindz/PHYPLUS-light-controller/blob/main/docs/screenshots/morse.png). De screenshots zijn gemaakt met gesimuleerde lampen; ze tonen dus de interface, niet een live BLE-sessie.

## Wat visueel overeenkomt

- **Kleur en sfeer:** beide gebruiken een bijna zwarte achtergrond (`#0A0A0C`), donkergrijze oppervlakken, lichte tekst en amber als standaardaccent (`#FACC15`). Ook de belangrijkste oppervlaktekleuren (`#141418`, `#1C1C22` en `#26262D`) komen overeen.
- **Componenttaal:** beide volgen Material 3-conventies voor kaarten, knoppen, geselecteerde segmenten, afgeronde lamptegels en statuskleuren. Het hoofdscherm bevat in beide versies dezelfde herkenbare groepen: actuele lampstatus, lampgrid, selectie, presets, kleurtemperatuur, helderheid en effecten.
- **Accentkeuze:** de webversie heeft dezelfde negen vaste accentkleuren als Android. Lampkleur blijft in beide versies onafhankelijk van het gekozen interface-accent.

## Concrete verschillen

| Onderdeel | BeamCtl Android | BeamCtl-web |
|---|---|---|
| **Navigatie en schermen** | Hoofdscherm, instellingen en debug zijn schermen; effecten openen als een uitschuifbaar venster met de tabs **Effects**, **Pads**, **Music** en **Morse**. | Bevat drie volledige weergaven: hoofdscherm, **Effects & strobe** en **Settings**. Er is geen tabbladbalk of Android-achtige effectensheet. |
| **Effectenscherm** | De effecten openen als modal bottom sheet over het hoofdscherm. De lampen blijven daardoor als context/preview zichtbaar. In liggende stand gebruikt de sheet een tweepaneelsindeling. | Effecten nemen een eigen pagina in met een terugknop, previewkaart, instellingen en effectgrid. De stylesheet past de breedte aan in korte liggende vensters, maar bouwt geen tweepaneelsheet. |
| **Knopgroepen** | Segmenten gebruiken de Material 3-groepering met kleinere binnenhoeken en afgeronde uiteinden. | Elk segment is nu een afzonderlijke capsuleknop met 8 px tussenruimte; er zijn geen vierkante binnenhoeken meer. Dit geldt voor presets, kleurtemperatuur, helderheid, effectopties en instellingen. |
| **Vorm en schaal** | Compose-layout schaalt met de Android-schermruimte en gebruikt een 8 dp-ritme, M3-typografie en app-brede componenten. Lampen en grote bedieningselementen vullen het telefoonscherm nadrukkelijk. | De pagina is maximaal 520 px breed (760 px in korte liggende vensters), met CSS-afmetingen in pixels. Dit geeft op brede schermen een smalle, gecentreerde controller en op mobiel een compactere webindeling. |
| **Typografie en iconen** | Jetpack Compose Material 3 en Android-iconen (waaronder Beam-specifieke iconen). | Material Web-componenten, Roboto en Material Symbols Rounded; de webfonts worden via Google Fonts geladen. Daardoor kunnen lettervormen, pictogrammen en hun beschikbaarheid afwijken van de Android-app. |
| **Accent op geselecteerde onderdelen** | De accentkleur wordt door het Material 3-kleurenschema afgeleid; Android ondersteunt naast de negen presets ook een eigen kleur via HSV-regelaars. | De accentkleur wordt met CSS-variabelen toegepast. Er is geen eigen kleurkiezer, alleen de negen vaste kleurstalen. De accentcontainer is bovendien een vaste transparante tint in plaats van de Android-variant die uit het kleurenschema wordt berekend. |
| **Hoofdscherm** | Past zich aan het volledige Android-venster aan; de lamptegels en bediening hebben een nadrukkelijke touch-first schaal. Contextuele hints zijn afhankelijk van de debuginstelling. | Gebruikt een gecentreerde, begrensde kolom. Hints zoals “Hold to save” en “Hold to slide” staan direct in de interface; op iOS kan ook een browserwaarschuwing verschijnen. |
| **Lampen instellen** | Biedt naast gridmapping onder meer een aanpasbaar rijen-/kolommengrid, **Show all**, sorteren op signaal en lampidentificatie met **Blink**. | Biedt vaste gridpresets (1×2, 2×2, 1×4, 2×4), mapping en scannen/koppelen. De Android-opties **Show all** en sorteren op signaal ontbreken. |
| **Instellingen en diagnose** | De accentkiezer bevat presets en een eigen HSV-kleurkiezer. Geavanceerde diagnostiek en debugtools staan op een apart debugscherm. | De pagina **Settings** bevat accentstalen, het strobe-off-niveau en een Bluetooth-log. Er is geen aparte diagnose-/debuginterface zoals in Android. |
| **Andere bediening** | Heeft aparte UI voor pads, muziekmodus, Morse en aangepaste effecten. | Deze schermen en bediening ontbreken in de huidige webinterface; ze zijn dus functionele verschillen, niet alleen andere styling. |

## Samenvatting

BeamCtl-web behoudt de donkere basis, amberaccenten en de hoofdschermindeling van BeamCtl Android. Het voelt echter meer als een compacte browsercontroller met losse pagina’s dan als de volledige Android-app: de belangrijkste visuele afwijking is de effectennavigatie, gevolgd door de begrensde webbreedte en de kleinere set schermen en accentopties.

## Bronnen in de code

- Web: [`index.html`](../index.html), [`styles.css`](../styles.css), [`src/material-theme.css`](../src/material-theme.css), [`app.js`](../app.js).
- Android: [`Theme.kt`](https://github.com/dev-mindz/PHYPLUS-light-controller/blob/main/app/src/main/java/com/h4control/ui/Theme.kt), [`Design.kt`](https://github.com/dev-mindz/PHYPLUS-light-controller/blob/main/app/src/main/java/com/h4control/ui/Design.kt), [`EffectsSheet.kt`](https://github.com/dev-mindz/PHYPLUS-light-controller/blob/main/app/src/main/java/com/h4control/ui/EffectsSheet.kt), [`SetupScreen.kt`](https://github.com/dev-mindz/PHYPLUS-light-controller/blob/main/app/src/main/java/com/h4control/ui/SetupScreen.kt) en [`AccentPicker.kt`](https://github.com/dev-mindz/PHYPLUS-light-controller/blob/main/app/src/main/java/com/h4control/ui/AccentPicker.kt).
