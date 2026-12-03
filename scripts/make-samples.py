#!/usr/bin/env python3
"""Creates small sample books (EPUB, PDF, CBZ, TXT, MD) for trying ShelfSync.
Usage: python3 scripts/make-samples.py <output-folder>"""
import os, struct, sys, zipfile, zlib

out = sys.argv[1] if len(sys.argv) > 1 else 'samples'
os.makedirs(out, exist_ok=True)

def png(w, h, rgb):
    raw = b''.join(b'\x00' + bytes(rgb) * w for _ in range(h))
    def chunk(t, d):
        return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b'')

# EPUB with cover and 5 chapters
with zipfile.ZipFile(os.path.join(out, 'The Lighthouse Keeper.epub'), 'w') as z:
    z.writestr(zipfile.ZipInfo('mimetype'), 'application/epub+zip', compress_type=zipfile.ZIP_STORED)
    z.writestr('META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>')
    chapters = []
    for i in range(1, 6):
        sentence = 'The keeper climbed the spiral stairs again, counting each of the hundred and twelve steps as the sea rolled grey beneath the lamp. '
        paras = ''.join(f'<p>Chapter {i}, paragraph {j}. {sentence * 3}</p>' for j in range(1, 25))
        z.writestr(f'OEBPS/ch{i}.xhtml', f'<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter {i}</title></head><body><h1>Chapter {i}</h1>{paras}</body></html>')
        chapters.append(i)
    z.writestr('OEBPS/cover.png', png(300, 450, (40, 90, 120)))
    z.writestr('OEBPS/nav.xhtml', '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head><body><nav epub:type="toc"><ol>' + ''.join(f'<li><a href="ch{i}.xhtml">Chapter {i}</a></li>' for i in chapters) + '</ol></nav></body></html>')
    manifest = ''.join(f'<item id="ch{i}" href="ch{i}.xhtml" media-type="application/xhtml+xml"/>' for i in chapters)
    spine = ''.join(f'<itemref idref="ch{i}"/>' for i in chapters)
    z.writestr('OEBPS/content.opf', f'<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">sample-lighthouse</dc:identifier><dc:title>The Lighthouse Keeper</dc:title><dc:creator>A. Sample</dc:creator><dc:language>en</dc:language><meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="cover" href="cover.png" media-type="image/png" properties="cover-image"/>{manifest}</manifest><spine>{spine}</spine></package>')

# PDF with 12 pages
objs, pages = [], []
def add(o):
    objs.append(o); return len(objs)
font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
pages_id = 1 + 12 * 2 + 1  # font, then a content+page pair per page
for n in range(1, 13):
    stream = f'BT /F1 36 Tf 72 700 Td (Page {n}) Tj ET BT /F1 14 Tf 72 660 Td (Sample PDF for ShelfSync) Tj ET'
    c = add(f'<< /Length {len(stream)} >>\nstream\n{stream}\nendstream')
    pages.append(add(f'<< /Type /Page /Parent {pages_id} 0 R /MediaBox [0 0 612 792] /Contents {c} 0 R /Resources << /Font << /F1 {font} 0 R >> >> >>'))
assert add('<< /Type /Pages /Kids [' + ' '.join(f'{p} 0 R' for p in pages) + f'] /Count {len(pages)} >>') == pages_id
cat = add(f'<< /Type /Catalog /Pages {pages_id} 0 R >>')
pdf, offsets = b'%PDF-1.4\n', []
for i, o in enumerate(objs, 1):
    offsets.append(len(pdf)); pdf += f'{i} 0 obj\n{o}\nendobj\n'.encode()
xref = len(pdf)
pdf += f'xref\n0 {len(objs)+1}\n0000000000 65535 f \n'.encode() + b''.join(f'{o:010d} 00000 n \n'.encode() for o in offsets)
pdf += f'trailer\n<< /Size {len(objs)+1} /Root {cat} 0 R >>\nstartxref\n{xref}\n%%EOF\n'.encode()
open(os.path.join(out, 'Field Guide.pdf'), 'wb').write(pdf)

# CBZ with 8 coloured pages
with zipfile.ZipFile(os.path.join(out, 'Tiny Comic.cbz'), 'w') as z:
    for i in range(1, 9):
        z.writestr(f'page{i}.png', png(400, 600, ((i * 30) % 255, 80, 200 - i * 20)))

open(os.path.join(out, 'Short Story.txt'), 'w').write('\n\n'.join(f'Part {i}\n\n' + ('It was a quiet evening by the harbour. ' * 40) for i in range(1, 30)))
open(os.path.join(out, 'reading-notes.md'), 'w').write('# Reading Notes\n\n' + '\n\n'.join(f'## Section {i}\n\n' + ('Some *notes* about the book. ' * 30) for i in range(1, 15)))
print('wrote samples to', out)
