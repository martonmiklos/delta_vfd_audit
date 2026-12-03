# Delta VFD Konfig – paraméter mentés / visszatöltés telefonról

Telepíthető web-app (PWA) Delta frekvenciaváltók paramétereinek kimentésére és visszatöltésére
**Android telefon + USB-OTG + USB-RS485 adapter** segítségével, Chrome böngészőből. Nincs szükség külön app-ra.
Elsődleges cél: **VFD-EL-W** (pl. VFD040EL43W-1), de a többi Delta típuson (VFD-EL, ME300, MS300, C200 …) is
működnie kell, mert a paraméterlistát a hajtásból olvassa ki, nem beégetett táblázatból.

## Hogyan működik
- **USB elérés:** Androidon a Chrome **WebUSB**-n keresztül éri el az adaptert; a soros driverek JavaScriptben
  vannak megírva (`js/serial.js`): CH340/CH341, FTDI, CP210x, PL2303, CDC-ACM (CH9102, CH343 stb.).
  Asztali Chrome/Edge-en a Web Serial API-t használja.
- **Automatikus keresés:** sorban végigpróbálja a gyári beállítást (9600, 7,N,2 ASCII, cím 1), az utoljára használtat,
  majd minden sebesség × formátum kombinációt (ASCII és RTU). A megtalált beállítást megjegyzi.
- **Mentés:** a Pr.GG.nn paraméter a `0xGGnn` regiszteren van. Az első mentéskor letapogatja a 00–14 csoportokat
  (EL-W-nél egyszerre csak 1 paraméter olvasható), a talált címlistát típuskód+szoftververzió szerint megjegyzi,
  így a következő mentés gyorsabb. A mentés a telefonon (IndexedDB) tárolódik, és alapból egy `.json` fájl is
  letöltődik a Letöltések mappába.
- **Visszatöltés:** ellenőrzi, hogy áll-e a hajtás, összehasonlítja a hajtással, és **csak az eltérő értékeket írja**.
  Több körben ír (ha pl. egy érték a max. frekvencia miatt elsőre nem fogadható el), a végén visszaolvasva ellenőriz.
  Típuskód-eltérésre figyelmeztet. Írásvédett hajtásnál (00.02 = 1) felajánlja a feloldást.
  A kommunikációs beállításokat (09.00 / 09.01 / 09.04) a legvégén írja, utána újra megkeresi a hajtást.
- **Soha nem írt paraméterek** (beállításokban módosítható): 00.00 típuskód, 00.01 névl. áram, **00.02 reset**
  (9/10 = gyári alaphelyzet!), 00.06–00.07 verzió, 00.08–00.09 jelszó.
- **Fájlok:** egy mentés = egy `.json` fájl. Betölthető fájlból (több is egyszerre), megosztható (e-mail, Drive,
  Messenger… az Android megosztás menüjével), az összes exportálható egy fájlba.

## Használat (terepen)
1. Adapter bekötése: RS485 **A(+) → hajtás RS485 +**, **B(−) → RS485 −**, ha van, GND/SG. VFD-EL-W-n az RJ45 aljzat.
2. Adapter a telefonba OTG-vel, Chrome-ban megnyitni az oldalt (vagy a telepített ikonról).
3. Első alkalommal: **Csatlakozás** → adapter kiválasztása (engedély). Később ez automatikus: bedugásra csatlakozik,
   megkeresi a hajtást.
4. **Konfig mentése** (opcionálisan előtte megnevezés). Kb. 10–30 s.
5. Visszatöltés: a listában **Visszatöltés** → megmutatja az eltéréseket → **Visszaírás**.
6. Javasolt utána: hajtás ki-be kapcsolása, majd **Összehasonlítás**.

## Telepítés (hosztolás)
A WebUSB csak **HTTPS**-en működik, ezért a mappát egy statikus tárhelyre kell feltenni, pl. GitHub Pages
(repo → Settings → Pages), Netlify, Cloudflare Pages vagy saját HTTPS webszerver. Build nincs, a fájlokat ahogy vannak.
Telefonon megnyitás után Chrome menü → **Alkalmazás telepítése / Hozzáadás a kezdőképernyőhöz**: ezután offline is működik.
A `test/` mappát nem kell feltölteni. Fájlok módosítása után az `sw.js`-ben a `VERSION`-t növelni kell.

## Tesztek
- `node test/sim.test.mjs` – Modbus RTU/ASCII, automatikus keresés, teljes mentés/visszatöltés szimulált EL-W hajtáson
  (RS485 echo-val és anélkül, írásvédelem, paraméter-függőség, kommunikációs beállítás váltás).
- `test/ui.html` – böngészős végponttól-végpontig teszt szimulált CH340 adapterrel (HTTP szerverről megnyitva).

## Ismert korlátok / teendők
- **Valódi hardveren még nem tesztelt.** A protokoll a VFD-EL-W kézikönyv alapján készült; az USB driverek a Linux
  driverek logikáját követik. Az első éles próbát érdemes egy nem kritikus hajtáson végezni.
- Az értékek nyers (raw) formában tárolódnak (pl. 60.00 Hz = 6000), paraméternevek nincsenek.
- Ha a hajtás jelszóval védett, az írás hibát ad – előbb a kezelőn kell feloldani.
- Ha a WebUSB valamely telefonon nem működik (pl. a gyártó letiltja), a kód változtatás nélkül becsomagolható
  natív Android app-ba (Capacitor / TWA).
