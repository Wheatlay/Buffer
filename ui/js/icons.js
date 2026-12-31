"use strict";
/* Buffer's own icons: 24 x 24, one line width, round ends. Each has a part that is "now" (full) and a part that is "trail"
   (faded, after the |), like the bars of the logo. They take the colour of the text around them. */
(function () {
  const blade = (a) => `<path transform="rotate(${a} 12 12)" d="M12 9.6c-3-1.2-3.4-5.8-.4-6.6 3-.7 4.600 2.600 2.200 5.400"/>`;
  const I = {
    lib: '<rect x="7" y="5" width="14" height="14" rx="3"/><path d="M12.200 9.300v5.400l4.600-2.700z"/>|<path d="M3 8v8M5 6.500v11"/>',
    eq: '<path d="M5 13v7M12 4v3M12 11v9M19 15v5"/><circle cx="5" cy="11" r="2"/><circle cx="12" cy="9" r="2"/><circle cx="19" cy="13" r="2"/>|<path d="M5 4v5M19 4v7"/>',
    snd: '<path d="M4 9.500v5h3.500L12 18.500v-13L7.500 9.500z"/><path d="M15.500 9a4 4 0 0 1 0 6"/>|<path d="M18.300 6.500a7.700 7.700 0 0 1 0 11"/>',
    rgb: '<circle cx="12" cy="8.500" r="5"/><circle cx="8" cy="15" r="5"/>|<circle cx="16" cy="15" r="5"/>',
    fans: blade(0) + blade(120) + blade(240) + '<circle cx="12" cy="12" r="1.600"/>|<circle cx="12" cy="12" r="10"/>',
    fps: '<path d="M4.500 18a9 9 0 1 1 15 0"/><path d="M12 14l4-5"/><circle cx="12" cy="14" r="1.300"/>|<path d="M8 20h8"/>',
    tune: '<rect x="6" y="6" width="12" height="12" rx="2.500"/><path d="M12.800 8.500l-3 4h4.200l-3 3.500"/>|<path d="M9.500 6V3M14.500 6V3M9.500 21v-3M14.500 21v-3M6 9.500H3M6 14.500H3M21 9.500h-3M21 14.500h-3"/>',
    mon: '<rect x="3" y="4" width="18" height="12" rx="2.500"/><path d="M12 16v4"/>|<path d="M8 20h8M7 12l3-3"/>',
    set: '<path d="M4 7h8M18 7h2M4 17h2M12 17h8"/><circle cx="15" cy="7" r="2.500"/><circle cx="9" cy="17" r="2.500"/>|<path d="M4 12h16"/>',
    stock: '<path d="M12 3.500l7.500 4v9L12 20.500l-7.500-4v-9z"/>|<path d="M4.500 7.500l7.500 4 7.500-4M12 11.500v9"/>',
    quiet: '<path d="M19.500 14.500A8 8 0 1 1 10 4.500a6.500 6.500 0 0 0 9.500 10z"/>|<path d="M15 4h4l-4 4.500h4"/>',
    same: '<path d="M12 3v18M4.200 7.500l15.600 9M19.800 7.500l-15.600 9"/>|<path d="M9.500 4.500L12 7l2.500-2.500M9.500 19.500L12 17l2.500 2.500"/>',
    max: '<path d="M13.500 3L6 13.500h5.500L10.500 21 18 10.500h-5.500z"/>|<path d="M3 8h3M2.500 12H5M3 16h2"/>',
    balance: '<path d="M4 15a8 8 0 0 1 16 0"/><path d="M12 15V9.500"/><circle cx="12" cy="15" r="1.300"/>|<path d="M4 19h16"/>',
    own: '<path d="M5 19l1-4L16 5l3 3L9 18z"/>|<path d="M13 20h7"/>',
    card: '<rect x="3" y="6" width="17" height="10" rx="2"/><circle cx="9" cy="11" r="2.600"/><path d="M15 9v4"/>|<path d="M6 16v3M10 16v3M14 16v2M20 8h1.500"/>',
    undo: '<path d="M8.500 5L4 9.500 8.500 14"/><path d="M4 9.500h10a5.500 5.500 0 0 1 0 11h-3"/>|',
    redo: '<path d="M15.500 5L20 9.500 15.500 14"/><path d="M20 9.500H10a5.500 5.500 0 0 0 0 11h3"/>|',
    clock: '<circle cx="12" cy="12" r="8.500"/><path d="M12 7.500V12l3 2"/>|',
    volt: '<path d="M13 3.500L6.500 13H12l-1 7.500L17.500 11H12z"/>|',
    power: '<path d="M8.500 3.500V8M15.500 3.500V8M6 8h12v3a6 6 0 0 1-12 0zM12 17v3.500"/>|',
    temp: '<path d="M14 13.500V5.500a2 2 0 0 0-4 0v8a4 4 0 1 0 4 0z"/><path d="M12 9v7"/>|',
    ram: '<rect x="3" y="7" width="18" height="9" rx="1.500"/><path d="M7 10v3M12 10v3M17 10v3"/>|<path d="M6 16v2.500M10 16v2.500M14 16v2.500M18 16v2.500"/>',
    drive: '<rect x="4" y="3" width="16" height="18" rx="2.500"/><circle cx="12" cy="10.500" r="4.500"/><path d="M12 10.500l4.500 6"/>|<path d="M7 18h4"/>',
    load: '<path d="M3 13h4l2.500-7 4 12L16 11l1.500 2H21"/>|',
    limit: '<path d="M4 6h16"/><path d="M12 20V9.500M8.500 13L12 9.500l3.500 3.500"/>|',
  };
  /** an icon as an element; unknown names give an empty one */
  App.icon = (name, size = 22) => {
    const e = document.createElement("span"), [now, trail] = (I[name] || "|").split("|");
    e.className = "icn"; e.setAttribute("aria-hidden", "true");
    e.innerHTML = `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.700" stroke-linecap="round" stroke-linejoin="round">${now}<g opacity=".38">${trail || ""}</g></svg>`;
    return e;
  };
})();
