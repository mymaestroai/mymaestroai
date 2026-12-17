#!/usr/bin/env python3
# Test fixtures for test/doc-text.test.js: python3 -I doc-text-fixtures.py <folder>
# Writes <folder>/two-page.pdf (page 1: a text layer "PAGE ONE alpha 4417"; page 2: a picture only, "SCANNED delta 8850")
# and <folder>/receipt photo.png ("RECEIPT total 72.50"). Needs Pillow.
import io, os, sys
from PIL import Image, ImageDraw, ImageFont

out = sys.argv[1]
FONT = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'

def picture(text, size, w, h):
    im = Image.new('RGB', (w, h), 'white')
    d = ImageDraw.Draw(im)
    d.text((40, h // 2 - size // 2), text, fill='black', font=ImageFont.truetype(FONT, size))
    return im

scan = picture('SCANNED delta 8850', 90, 1650, 400)
buf = io.BytesIO(); scan.save(buf, 'JPEG', quality=92); jpg = buf.getvalue()
picture('RECEIPT total 72.50', 70, 1000, 300).save(os.path.join(out, 'receipt photo.png'))

objs = {}
objs[1] = b'<< /Type /Catalog /Pages 2 0 R >>'
objs[2] = b'<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>'
objs[3] = b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>'
# "PAGE ONE alpha 4417" is only 16 characters, under the 20 that count as a text layer: a second line keeps this page on pdftotext.
c1 = b'BT /F1 24 Tf 72 700 Td (PAGE ONE alpha 4417) Tj 0 -30 Td (Notes of the example workshop) Tj ET'
objs[4] = b'<< /Length %d >>\nstream\n' % len(c1) + c1 + b'\nendstream'
objs[5] = b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
objs[6] = b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 7 0 R /Resources << /XObject << /Im0 8 0 R >> >> >>'
c2 = b'q 540 0 0 131 36 500 cm /Im0 Do Q'
objs[7] = b'<< /Length %d >>\nstream\n' % len(c2) + c2 + b'\nendstream'
objs[8] = (b'<< /Type /XObject /Subtype /Image /Width 1650 /Height 400 /ColorSpace /DeviceRGB /BitsPerComponent 8 '
           b'/Filter /DCTDecode /Length %d >>\nstream\n' % len(jpg)) + jpg + b'\nendstream'

pdf = bytearray(b'%PDF-1.4\n')
offs = {}
for n in sorted(objs):
    offs[n] = len(pdf)
    pdf += b'%d 0 obj\n' % n + objs[n] + b'\nendobj\n'
xref = len(pdf)
pdf += b'xref\n0 %d\n0000000000 65535 f \n' % (len(objs) + 1)
for n in sorted(objs):
    pdf += b'%010d 00000 n \n' % offs[n]
pdf += b'trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n' % (len(objs) + 1, xref)
open(os.path.join(out, 'two-page.pdf'), 'wb').write(bytes(pdf))
