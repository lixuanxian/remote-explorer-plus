const fs = require('node:fs');
const path = require('node:path');
const { Resvg } = require('@resvg/resvg-js');
const media = path.join(__dirname, '..', 'media');
const logo = new Resvg(fs.readFileSync(path.join(media, 'logo.svg')), {
  fitTo: { mode: 'width', value: 256 }
});
fs.writeFileSync(path.join(media, 'icon.png'), logo.render().asPng());

// These glyphs are drawn on a 16 px grid for the Remote Explorer action bar.
const shapes = {
  terminal: [
    '<rect x="1.25" y="2.5" width="13.5" height="11" rx="1.6"/>',
    '<path d="m4 5.8 2.4 2.3L4 10.4m4.5 0h3.3"/>'
  ],
  sftp: [
    '<path d="M4.5 13.5V2.3m-3 3 3-3 3 3"/>',
    '<path d="M11.5 2.5v11.2m-3-3 3 3 3-3"/>'
  ],
  browse: [
    '<path d="M1.25 12.5V3.4a1 1 0 0 1 1-1h3.5l1.8 1.9h5.7a1 1 0 0 1 1 1v1.4"/>',
    '<path d="M1.25 12.5 3.4 7h11.7l-1.9 5.7a1 1 0 0 1-1 .7H2.1a.85.85 0 0 1-.85-.9Z"/>'
  ]
};
for (const [theme, stroke, accent] of [['dark', '#d0d7e2', '#62decd'], ['light', '#354052', '#007e75']]) {
  for (const [name, [base, detail]] of Object.entries(shapes)) {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16" ' +
      'fill="none" stroke="' + stroke + '" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">\n' +
      '  ' + base + '\n  <g stroke="' + accent + '">' + detail + '</g>\n</svg>\n';
    fs.writeFileSync(path.join(media, name + '-' + theme + '.svg'), svg);
  }
}
