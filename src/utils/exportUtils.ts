import { Document, Packer, Paragraph, TextRun, HeadingLevel, PageBreak } from 'docx';
import { saveAs } from 'file-saver';

export interface ExportItem {
  title: string;
  text: string;
}

export const exportToWord = async (filename: string, items: ExportItem[]): Promise<boolean> => {
  try {
    const children: any[] = [];
    
    items.forEach((item, index) => {
      // Add title
      children.push(
        new Paragraph({
          text: item.title,
          heading: HeadingLevel.HEADING_1,
          bidirectional: true,
        })
      );
      
      // Add text (split by newlines to create paragraphs)
      const paragraphs = item.text.split('\n').map(line => 
        new Paragraph({
          children: [new TextRun({ text: line, rightToLeft: true })],
          bidirectional: true,
        })
      );
      children.push(...paragraphs);
      
      // Add page break if not the last item
      if (index < items.length - 1) {
        children.push(new Paragraph({ children: [new PageBreak()] }));
      }
    });

    const doc = new Document({
      sections: [{
        properties: {},
        children: children,
      }],
    });

    const blob = await Packer.toBlob(doc);
    saveAs(blob, `${filename}.docx`);
    return true;
  } catch (error) {
    console.error('Error exporting to Word:', error);
    return false;
  }
};

export const exportToTxt = (filename: string, items: ExportItem[]): boolean => {
  try {
    let content = '';
    items.forEach((item, index) => {
      if (items.length > 1) {
        content += `\n\n========== ${item.title} ==========\n\n`;
      }
      content += item.text;
      if (index < items.length - 1) {
        content += '\n\n';
      }
    });
    
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    saveAs(blob, `${filename}.txt`);
    return true;
  } catch (error) {
    console.error('Error exporting to TXT:', error);
    return false;
  }
};

export const exportToPdf = (filename: string, items: ExportItem[]): boolean => {
  try {
    const printWindow = window.open('', '_blank');
    if (!printWindow) {
      console.error("Popup blocked");
      return false;
    }

    let html = `
      <html dir="rtl" lang="he">
      <head>
        <title>${filename}</title>
        <style>
          body { font-family: Arial, Helvetica, sans-serif; padding: 20px; line-height: 1.6; color: #333; }
          h1 { color: #1a1a1a; border-bottom: 1px solid #eee; padding-bottom: 10px; margin-top: 0; }
          .page-break { page-break-before: always; }
          p { white-space: pre-wrap; margin-bottom: 1em; }
          @media print {
            body { padding: 0; }
            button { display: none; }
          }
        </style>
      </head>
      <body>
    `;

    items.forEach((item, index) => {
      if (index > 0) {
        html += `<div class="page-break"></div>`;
      }
      html += `<h1>${item.title}</h1>`;
      html += `<p>${item.text.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`;
    });

    html += `
        <script>
          window.onload = () => {
            window.print();
            // We don't auto-close immediately so the user has time to interact with the print dialog
          };
        </script>
      </body>
      </html>
    `;

    printWindow.document.write(html);
    printWindow.document.close();
    return true;
  } catch (error) {
    console.error('Error exporting to PDF:', error);
    return false;
  }
};

export const shareToWhatsApp = (text: string): boolean => {
  try {
    const url = `https://wa.me/?text=${encodeURIComponent(text)}`;
    window.open(url, '_blank');
    return true;
  } catch (error) {
    console.error('Error sharing to WhatsApp:', error);
    return false;
  }
};

export const shareToEmail = (subject: string, body: string): boolean => {
  try {
    const url = `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
    window.location.href = url;
    return true;
  } catch (error) {
    console.error('Error sharing to Email:', error);
    return false;
  }
};

export const shareViaWebShare = async (title: string, text: string): Promise<boolean> => {
  try {
    if (navigator.share) {
      await navigator.share({
        title,
        text,
      });
      return true;
    }
    return false;
  } catch (error) {
    console.error('Error with Web Share API:', error);
    return false;
  }
};
