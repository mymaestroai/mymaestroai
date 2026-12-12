'use strict';
// One line of guidance for agents whose shell runs in a sandbox container (sandbox/Dockerfile installs these tools).
const BOX_PDF_LINE = 'Your box has PDF and scan tools: pdftotext -layout file.pdf - (text), pdfinfo (pages), pdftoppm -r 110 -png -f N -l N file.pdf page (a page as a picture), tesseract image.png - (text from a photo or scan), and python3 with pypdf.';

/** boxToolsNote(inBox) -> the line (with a leading blank line) for an agent whose shell is in a working box, else ''. */
function boxToolsNote(inBox) { return inBox ? `\n\n${BOX_PDF_LINE}` : ''; }

module.exports = { BOX_PDF_LINE, boxToolsNote };
