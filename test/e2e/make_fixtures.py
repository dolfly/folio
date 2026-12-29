#!/usr/bin/env python3
"""Generate minimal but valid TXT / EPUB / PDF fixtures for Folio import tests."""
import io, os, struct, zipfile, zlib

HERE = os.path.dirname(os.path.abspath(__file__)); os.makedirs(os.path.join(HERE, 'fixtures'), exist_ok=True)

# ---------- 1. TXT ----------
txt = "The Testing of a Book\n\nby T. O. Verifier\n\n" + "\n\n".join(
    f"Chapter {i}\n\n" + ("This is paragraph %d of chapter %d. It exists so the typesetter has "
    "enough lines to fill several pages and give the reader somewhere to turn to. " % (j, i)) * 6
    for i in range(1, 4) for j in [i]
)
with open(os.path.join(HERE, 'fixtures', 'sample.txt'), 'w', encoding='utf-8') as f:
    f.write(txt)

# ---------- 2. EPUB (minimal EPUB 3) ----------
container = '''<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>'''
opf = '''<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:test-fixture-0001</dc:identifier>
    <dc:title>Fixture EPUB</dc:title>
    <dc:creator>Fixture Author</dc:creator>
    <dc:language>en</dc:language>
    <meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="c2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="c1"/><itemref idref="c2"/></spine>
</package>'''
nav = '''<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Fixture EPUB</title></head>
<body><nav epub:type="toc"><ol><li><a href="c1.xhtml">One</a></li><li><a href="c2.xhtml">Two</a></li></ol></nav></body></html>'''
chapter = '''<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>%s</title></head>
<body><h1>%s</h1>%s</body></html>'''
body1 = ''.join(f'<p>EPUB chapter one paragraph {i}. Words for the typesetter to lay out on the page.</p>' for i in range(30))
body2 = ''.join(f'<p>EPUB chapter two paragraph {i}. More words so the book has a second chapter.</p>' for i in range(30))
with zipfile.ZipFile(os.path.join(HERE, 'fixtures', 'sample.epub'), 'w') as z:
    z.writestr(zipfile.ZipInfo('mimetype'), 'application/epub+zip', compress_type=zipfile.ZIP_STORED)
    z.writestr('META-INF/container.xml', container, compress_type=zipfile.ZIP_DEFLATED)
    z.writestr('OEBPS/content.opf', opf, compress_type=zipfile.ZIP_DEFLATED)
    z.writestr('OEBPS/nav.xhtml', nav, compress_type=zipfile.ZIP_DEFLATED)
    z.writestr('OEBPS/c1.xhtml', chapter % ('One', 'One', body1), compress_type=zipfile.ZIP_DEFLATED)
    z.writestr('OEBPS/c2.xhtml', chapter % ('Two', 'Two', body2), compress_type=zipfile.ZIP_DEFLATED)

# ---------- 3. PDF (one page, valid xref) ----------
def make_pdf(path):
    objects = []
    content = b"BT /F1 18 Tf 72 720 Td (Hello from the PDF fixture - page one of one.) Tj ET"
    objects.append(b"<< /Type /Catalog /Pages 2 0 R >>")
    objects.append(b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>")
    objects.append(b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>")
    objects.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    objects.append(b"<< /Length %d >>\nstream\n%s\nendstream" % (len(content), content))
    out = io.BytesIO()
    out.write(b"%PDF-1.4\n")
    offsets = []
    for i, obj in enumerate(objects, 1):
        offsets.append(out.tell())
        out.write(b"%d 0 obj\n%s\nendobj\n" % (i, obj))
    xref = out.tell()
    out.write(b"xref\n0 %d\n" % (len(objects) + 1))
    out.write(b"0000000000 65535 f \n")
    for off in offsets:
        out.write(b"%010d 00000 n \n" % off)
    out.write(b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objects) + 1, xref))
    with open(path, 'wb') as f:
        f.write(out.getvalue())

make_pdf(os.path.join(HERE, 'fixtures', 'sample.pdf'))

for name in ('sample.txt', 'sample.epub', 'sample.pdf'):
    print(name, os.path.getsize(os.path.join(HERE, 'fixtures', name)), 'bytes')
