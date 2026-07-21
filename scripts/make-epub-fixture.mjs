// Builds a minimal but valid EPUB for the drive test — one chapter with a
// heading and two sentences, wrapped in the container.xml → .opf → spine trail
// that extractEpub() follows. Run: node scripts/make-epub-fixture.mjs
import { zipSync, strToU8 } from 'fflate';
import { writeFileSync } from 'node:fs';

const container = `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

const opf = `<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Sample EPUB</dc:title>
  </metadata>
  <manifest>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
  </spine>
</package>`;

const ch1 = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Chapter One</title></head>
  <body>
    <h1>Chapter One</h1>
    <p>The parrot opened the book. It began to read aloud.</p>
  </body>
</html>`;

// `mimetype` must be the first entry and stored uncompressed per the EPUB spec.
const zip = zipSync({
  mimetype: [strToU8('application/epub+zip'), { level: 0 }],
  'META-INF/container.xml': strToU8(container),
  'OEBPS/content.opf': strToU8(opf),
  'OEBPS/ch1.xhtml': strToU8(ch1),
});

writeFileSync(new URL('../test/fixtures/sample.epub', import.meta.url), zip);
console.log('wrote test/fixtures/sample.epub');
