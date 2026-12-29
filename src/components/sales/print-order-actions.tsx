'use client';

import { Button } from '@/components/ui/button';
import { Printer, Download } from 'lucide-react';

/** The width the invoice is laid out at for the PDF, about an A4 page at 96 dpi. */
const PDF_LAYOUT_WIDTH_PX = 760;
/** The PDF page's margin on every side. */
const PDF_MARGIN_MM = 12;
/** An invoice up to this much taller than one page is shrunk onto one page. */
const FIT_ON_ONE_PAGE = 1.25;

/**
 * The lowest pixel row at or above `y`, and at most `reach` rows above it, that
 * is one colour from edge to edge: a place to cut between two pages that goes
 * through no text. With none in reach, `y` itself.
 */
function blankLineAbove(canvas: HTMLCanvasElement, y: number, reach: number): number {
  const context = canvas.getContext('2d');
  const from = Math.max(1, y - reach);
  if (!context || y <= from) return y;
  const { data } = context.getImageData(0, from, canvas.width, y - from + 1);
  const rowBytes = canvas.width * 4;
  for (let row = y - from; row >= 0; row--) {
    const start = row * rowBytes;
    let blank = true;
    for (let i = start + 4; i < start + rowBytes && blank; i += 4) {
      blank =
        Math.abs(data[i] - data[start]) < 8 &&
        Math.abs(data[i + 1] - data[start + 1]) < 8 &&
        Math.abs(data[i + 2] - data[start + 2]) < 8;
    }
    if (blank) return from + row;
  }
  return y;
}

interface PrintOrderActionsProps {
  orderNumber: string | number;
  invoiceContentId: string;
}

export function PrintOrderActions({ orderNumber, invoiceContentId }: PrintOrderActionsProps) {
  const handlePrint = () => {
    window.print();
  };

  const handleDownloadPDF = async () => {
    const element = document.getElementById(invoiceContentId);
    if (!element) return;

    try {
      // Load libraries from CDN dynamically
      // @ts-ignore
      if (!window.html2canvas || !window.jspdf) {
        await Promise.all([
          new Promise<void>((resolve, reject) => {
            // @ts-ignore
            if (window.html2canvas) {
              resolve();
              return;
            }
            const script = document.createElement('script');
            script.src = 'https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js';
            script.onload = () => resolve();
            script.onerror = () => reject(new Error('Failed to load html2canvas'));
            document.head.appendChild(script);
          }),
          new Promise<void>((resolve, reject) => {
            // @ts-ignore
            if (window.jspdf) {
              resolve();
              return;
            }
            const script = document.createElement('script');
            script.src = 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.2/jspdf.umd.min.js';
            script.onload = () => resolve();
            script.onerror = () => reject(new Error('Failed to load jsPDF'));
            document.head.appendChild(script);
          })
        ]);
      }

      // @ts-ignore
      const html2canvas = window.html2canvas;
      // @ts-ignore
      const jsPDF = window.jspdf.jsPDF;

      // Wait for the web fonts, or the picture's Persian is in a fallback font.
      await document.fonts?.ready;

      // Photograph a copy of the invoice laid out at one fixed width, so the
      // PDF looks the same from a phone or a wide screen. The copy leaves out
      // the buttons (data-html2canvas-ignore) and gets a little padding, so
      // its last line is never cut.
      const canvas = await html2canvas(element, {
        scale: 2,
        useCORS: true,
        logging: false,
        backgroundColor: '#ffffff',
        windowWidth: PDF_LAYOUT_WIDTH_PX + 200,
        scrollX: 0,
        scrollY: 0,
        onclone: (doc: Document) => {
          const copy = doc.getElementById(invoiceContentId);
          if (!copy) return;
          copy.style.width = `${PDF_LAYOUT_WIDTH_PX}px`;
          copy.style.maxWidth = 'none';
          copy.style.margin = '0';
          copy.style.padding = '8px 0 16px';
        },
      });

      // A4 with a margin on every side. JPEG keeps the file small; a PNG of
      // the same picture was over 10 MB.
      const pdf = new jsPDF('p', 'mm', 'a4');
      const pageWidth = pdf.internal.pageSize.getWidth();
      const pageHeight = pdf.internal.pageSize.getHeight();
      const boxWidth = pageWidth - 2 * PDF_MARGIN_MM;
      const boxHeight = pageHeight - 2 * PDF_MARGIN_MM;
      const mmPerPx = boxWidth / canvas.width;
      const fullHeight = canvas.height * mmPerPx;

      if (fullHeight <= boxHeight * FIT_ON_ONE_PAGE) {
        // One page: shrink a slightly long invoice rather than spill one line over.
        const scale = Math.min(1, boxHeight / fullHeight);
        const width = boxWidth * scale;
        const height = fullHeight * scale;
        pdf.addImage(canvas.toDataURL('image/jpeg', 0.92), 'JPEG', PDF_MARGIN_MM + (boxWidth - width) / 2, PDF_MARGIN_MM, width, height);
      } else {
        // A long invoice: cut the picture into page-high slices, each inside the
        // margins, and cut each where a blank line runs across, not through a row.
        const sliceHeightPx = Math.floor(boxHeight / mmPerPx);
        for (let top = 0, page = 0; top < canvas.height; page++) {
          const height =
            canvas.height - top <= sliceHeightPx
              ? canvas.height - top
              : blankLineAbove(canvas, top + sliceHeightPx, Math.floor(sliceHeightPx * 0.2)) - top;
          const slice = document.createElement('canvas');
          slice.width = canvas.width;
          slice.height = height;
          const context = slice.getContext('2d');
          if (!context) throw new Error('canvas unavailable');
          context.fillStyle = '#ffffff';
          context.fillRect(0, 0, slice.width, slice.height);
          context.drawImage(canvas, 0, top, canvas.width, height, 0, 0, canvas.width, height);
          if (page > 0) pdf.addPage();
          pdf.addImage(slice.toDataURL('image/jpeg', 0.92), 'JPEG', PDF_MARGIN_MM, PDF_MARGIN_MM, boxWidth, height * mmPerPx);
          top += height;
        }
      }

      // Save PDF
      pdf.save(`فاکتور_${orderNumber}.pdf`);
    } catch (error) {
      console.error('Error generating PDF:', error);
      // Fallback: Open print dialog
      window.print();
    }
  };

  return (
    <div className="mb-8 flex justify-end gap-2 print:hidden" data-html2canvas-ignore="true">
      <Button onClick={handlePrint} variant="outline" className="text-foreground dark:text-white border-foreground dark:border-gray-300 hover:bg-accent dark:hover:bg-gray-800">
        <Printer className="w-4 h-4 ml-2" />
        چاپ فاکتور
      </Button>
      <Button onClick={handleDownloadPDF} variant="outline" className="text-foreground dark:text-white border-foreground dark:border-gray-300 hover:bg-accent dark:hover:bg-gray-800">
        <Download className="w-4 h-4 ml-2" />
        دانلود PDF
      </Button>
    </div>
  );
}

