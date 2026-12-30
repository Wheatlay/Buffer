// Generates pl.html from index.html. Run: node docs/build-pl.js
// Every English string must be found, otherwise the script stops (so edits in index.html are not silently missed).
const fs = require("fs");
let h = fs.readFileSync(__dirname + "/index.html", "utf8");
const T = [
	['<html lang="en">', '<html lang="pl">'],
	["<title>Buffer — save the clip after it happens</title>", "<title>Buffer — zapisz klip po fakcie</title>"],
	["Always-on clip recorder and editor for Windows, with live EQ, a sound switcher, RGB, fan curves and an FPS overlay. Small on purpose: no launcher, no account.", "Nagrywarka i edytor klipów na Windows, działa cały czas. Do tego korektor na żywo, przełącznik dźwięku, RGB, krzywe wentylatorów i nakładka FPS. Celowo mały: bez launchera, bez konta."],
	['<a class="lang" href="pl.html" hreflang="pl">PL</a>', '<a class="lang" href="index.html" hreflang="en">EN</a>'],
	["<h1>Save the clip <span>after</span> it happens.</h1>", "<h1>Zapisz klip <span>po</span> fakcie.</h1>"],
	["<p>Always-on clip recorder and editor for Windows. Small on purpose: no launcher, no account, nothing to babysit.</p>", "<p>Nagrywarka i edytor klipów na Windows, która działa cały czas. Celowo mała: bez launchera, bez konta, nic do pilnowania.</p>"],
	[">Download for Windows</a>", ">Pobierz na Windows</a>"],
	['alt="Library"', 'alt="Biblioteka"'],
	['alt="Editor"', 'alt="Edytor"'],
	["<u>installer</u></b><span>the whole thing</span>", "<u>instalator</u></b><span>całość</span>"],
	["<u>hotkey</u></b><span>to save what just happened</span>", "<u>skrót</u></b><span>żeby zapisać to, co się stało</span>"],
	["<u>audio tracks</u></b><span>game, voice chat, microphone</span>", "<u>ścieżki dźwięku</u></b><span>gra, czat głosowy, mikrofon</span>"],
	["<u>questions</u></b><span>during install</span>", "<u>pytań</u></b><span>przy instalacji</span>"],
	[">The recorder<", ">Nagrywarka<"],
	["Record, find, trim, share", "Nagraj, znajdź, przytnij, wyślij"],
	["<h3>Always on</h3><p>Keeps the last minutes in the background (NVENC when your GPU has it). One hotkey saves what just happened as an MP4.</p>", "<h3>Zawsze włączony</h3><p>Trzyma ostatnie minuty w tle (NVENC, jeśli karta go ma). Jeden skrót zapisuje to, co się właśnie stało, jako MP4.</p>"],
	["<h3>Three audio tracks</h3><p>Game, voice chat and microphone are saved separately, so you can mute or fix any of them later. Devices that disappear are picked up again, and Buffer warns you when your mic ends up in the game track.</p>", "<h3>Trzy ścieżki dźwięku</h3><p>Gra, czat głosowy i mikrofon zapisują się osobno, więc każdą możesz później wyciszyć albo poprawić. Urządzenia, które znikną, są podejmowane ponownie, a Buffer ostrzega, gdy mikrofon trafi do ścieżki gry.</p>"],
	["<h3>Big libraries, no lag</h3><p>Thousands of clips stay smooth. Sort by game or group by date, with favorites, search and bulk actions. Clips from other recorders are filed by their folder.</p>", "<h3>Duże biblioteki bez lagów</h3><p>Tysiące klipów i wciąż płynnie. Sortowanie po grze albo grupowanie po dacie, ulubione, wyszukiwanie i akcje na wielu naraz. Klipy z innych nagrywarek trafiają do grup według folderu.</p>"],
	["<h3>Edit and export to size</h3><p>Trim, crop to 16:9, change speed, set volume and loudness per track on a zoomable timeline. Export for Discord (10 MB), Boost (50 MB) or 500 MB and drag it in.</p>", "<h3>Edycja i eksport do rozmiaru</h3><p>Przycinanie, kadr 16:9, prędkość, głośność i loudness każdej ścieżki na przybliżanej osi czasu. Eksport pod Discorda (10 MB), Boost (50 MB) albo 500 MB i przeciągasz plik.</p>"],
	[">Optional extras<", ">Dodatki do wyboru<"],
	["Your whole setup, one tray icon", "Cały twój setup, jedna ikona w zasobniku"],
	["Each one is off until you turn it on, and its helper is installed only then.", "Każdy jest wyłączony, dopóki go nie włączysz, i dopiero wtedy instaluje się jego program pomocniczy."],
	["<span class=\"eyebrow\">Live EQ</span><h3>Seven bands, no added delay</h3><p>A 7-band parametric EQ for your outputs and your mic, with presets, AutoEQ for your headphones, per-game presets and an output switch on a hotkey. Runs on Equalizer APO, installed only if you turn the EQ on.</p>", "<span class=\"eyebrow\">Korektor na żywo</span><h3>Siedem pasm, zero opóźnienia</h3><p>7-pasmowy korektor parametryczny dla wyjść i mikrofonu: presety, AutoEQ dla twoich słuchawek, presety per gra i przełączanie wyjścia skrótem. Działa na Equalizer APO, instalowanym dopiero po włączeniu korektora.</p>"],
	['alt="Live EQ: 7-band parametric EQ with presets"', 'alt="Korektor na żywo: 7 pasm z presetami"'],
	["<span class=\"eyebrow\">Sound Switcher</span><h3>Every device, every app</h3><p>A tray mixer: every playback device and every app's volume, change the default output, scroll the icon to change volume, switch output or mic on a hotkey with a short popup. The EQ follows.</p>", "<span class=\"eyebrow\">Przełącznik dźwięku</span><h3>Każde urządzenie, każda aplikacja</h3><p>Mikser w zasobniku: każde urządzenie i głośność każdej aplikacji, zmiana domyślnego wyjścia, głośność kółkiem na ikonie, przełączanie wyjścia albo mikrofonu skrótem z krótkim okienkiem. Korektor idzie za nim.</p>"],
	['alt="Sound Switcher: tray mixer with per-app volume and output switching"', 'alt="Przełącznik dźwięku: mikser z głośnością aplikacji"'],
	["<span class=\"eyebrow\">RGB</span><h3>All your lights on a model of your desk</h3><p>Ready-made looks for every light at once, or a 3D/2D model of your desk with synced effects. Colour calibration, profiles and share codes. Runs on OpenRGB, installed only if you ask.</p>", "<span class=\"eyebrow\">RGB</span><h3>Wszystkie światła na modelu biurka</h3><p>Gotowe wyglądy dla wszystkich świateł naraz albo model 3D/2D biurka ze zsynchronizowanymi efektami. Kalibracja kolorów, profile i kody do udostępniania. Działa na OpenRGB, instalowanym tylko na życzenie.</p>"],
	['alt="RGB: lights of your PC on a 3D model of your desk"', 'alt="RGB: światła komputera na modelu 3D biurka"'],
	["<span class=\"eyebrow\">Fan curves</span><h3>One click, or full control</h3><p>Quiet, Normal or Performance, or Advanced curves, wiring and a case view with live speeds and airflow. Finds each fan by spinning it, imports FanControl. If Buffer stops, the fans go back to the board's settings. Needs admin approval once.</p>", "<span class=\"eyebrow\">Krzywe wentylatorów</span><h3>Jedno kliknięcie albo pełna kontrola</h3><p>Cicho, Normalnie albo Wydajnie, albo zaawansowane krzywe, podłączenia i widok obudowy z prędkościami i przepływem na żywo. Znajduje każdy wentylator, rozkręcając go, importuje FanControl. Gdy Buffer się zatrzyma, wentylatory wracają do ustawień płyty. Raz wymaga zgody administratora.</p>"],
	["<span class=\"eyebrow\">FPS overlay</span><h3>See what your game is doing</h3><p>Frame rate, 1% low, stutters, GPU, CPU and memory in a corner of the game. Build your own presets as numbers, bars or graphs and switch them on a hotkey. Nothing is put into the game, and your clips stay clean.</p>", "<span class=\"eyebrow\">Nakładka FPS</span><h3>Zobacz, co robi twoja gra</h3><p>Liczba klatek, 1% low, przycięcia, GPU, CPU i pamięć w rogu gry. Składaj własne zestawy z liczb, pasków albo wykresów i przełączaj je skrótem. Nic nie trafia do gry, a klipy zostają czyste.</p>"],
	['alt="FPS overlay: presets and a preview"', 'alt="Nakładka FPS: zestawy i podgląd"'],
	["<span class=\"eyebrow\">Monitors</span><h3>Your monitor without its buttons</h3><p>Brightness, picture mode, input, refresh rate and HDR for every monitor, in one place and on shortcuts. Off works like the power button. Advanced adds the maker's own settings. Goes through the video cable, nothing to install.</p>", "<span class=\"eyebrow\">Monitory</span><h3>Monitor bez szukania przycisków</h3><p>Jasność, tryb obrazu, wejście, odświeżanie i HDR każdego monitora, w jednym miejscu i pod skrótami. Wyłączanie działa jak przycisk zasilania. Zaawansowane dodają własne ustawienia producenta. Idzie przez kabel wideo, nic się nie instaluje.</p>"],
	['alt="Monitors: brightness, picture mode and input of every monitor"', 'alt="Monitory: jasność, tryb obrazu i wejście każdego monitora"'],
	['alt="Fan curves: curves and case view with live fan speeds"', 'alt="Wentylatory: krzywe i widok obudowy"'],
	[">Speaks your language<", ">Mówi twoim językiem<"],
	["<h2>Nine languages</h2>", "<h2>Dziewięć języków</h2>"],
	["<small>Windows 10 and 11 · installs in a minute</small>", "<small>Windows 10 i 11 · instalacja w minutę</small>"],
	[">Source on GitHub</a> · MIT license", ">Kod na GitHubie</a> · licencja MIT"],
];
for (const [en, pl] of T) {
	if (!h.includes(en)) { console.error("NOT FOUND: " + en); process.exit(1); }
	h = h.split(en).join(pl);
}
fs.writeFileSync(__dirname + "/pl.html", h);
console.log("pl.html written, " + T.length + " replacements");
