const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { PDFDocument, PDFName, PDFArray, PDFRawStream, PDFRef } = require('pdf-lib');
const Document = require('../models/document.model');
const { execFile } = require('child_process');
const printConfig = require('../config/printConfig');

/**
 * Pure Node.js fallback blank & near-blank page analyzer when Python/PyMuPDF is unavailable (e.g. Render Linux).
 * Inspects PDF content streams and XObjects so faint text, signatures, images, and diagrams are strictly preserved.
 */
function decompressStreamBytes(rawStream) {
    if (!rawStream || !rawStream.contents) return '';
    let bytes = Buffer.from(rawStream.contents);
    try {
        const filter = rawStream.dict ? rawStream.dict.get(PDFName.of('Filter')) : null;
        const filterStr = filter ? filter.toString() : '';
        if (filterStr.includes('FlateDecode')) {
            bytes = zlib.inflateSync(bytes);
        }
    } catch (_) {
        // Fallback to raw ASCII if stream is uncompressed or partial
    }
    return bytes.toString('latin1');
}

function collectStreamStrings(contentsNode, context) {
    if (!contentsNode) return [];
    const resolved = contentsNode instanceof PDFRef ? context.lookup(contentsNode) : contentsNode;
    if (!resolved) return [];

    if (resolved instanceof PDFRawStream) {
        return [decompressStreamBytes(resolved)];
    }
    if (resolved instanceof PDFArray) {
        const chunks = [];
        for (let i = 0; i < resolved.size(); i++) {
            chunks.push(...collectStreamStrings(resolved.get(i), context));
        }
        return chunks;
    }
    return [];
}

function extractTextAndOps(streamText) {
    let textChars = '';
    const litMatches = streamText.match(/\((?:\\.|[^\\()])*\)/g) || [];
    for (const lit of litMatches) {
        const inner = lit.slice(1, -1).replace(/\\([\\()nrt])/g, ' ');
        textChars += inner;
    }

    // Decode ASCII hex strings <...> Tj/TJ (used by pdf-lib WinAnsi encoding), leaving non-ASCII CID glyph strings marked
    let unreadableHexOps = 0;
    const hexRegex = /<([0-9A-Fa-f]{2,})>\s*(?:Tj|TJ)?/g;
    let m;
    while ((m = hexRegex.exec(streamText)) !== null) {
        const hex = m[1];
        if (hex.length % 2 === 0) {
            const buf = Buffer.from(hex, 'hex');
            let printable = '';
            let printableCount = 0;
            for (let i = 0; i < buf.length; i++) {
                const b = buf[i];
                if (b >= 32 && b <= 126) {
                    printable += String.fromCharCode(b);
                    printableCount++;
                }
            }
            if (printableCount >= buf.length * 0.75 && printableCount > 0) {
                textChars += ' ' + printable;
            } else {
                unreadableHexOps++;
            }
        } else {
            unreadableHexOps++;
        }
    }

    const cleanText = textChars.replace(/\s+/g, ' ').trim();

    // Count vector graphics & XObject drawing calls
    const pathOps = (streamText.match(/(?:^|\s)(?:m|l|c|v|y|re|S|s|f|F|f\*|B|b|n)\b/g) || []).length;
    const xObjCalls = (streamText.match(/(?:^|\s)\/[A-Za-z0-9._-]+\s+Do\b/g) || []).length;
    const inlineImgs = (streamText.match(/\bBI\b[\s\S]*?\bID\b/g) || []).length;

    return {
        cleanText,
        hexTextOps: unreadableHexOps,
        pathOps,
        xObjCalls,
        inlineImgs
    };
}

async function analyzePdfWithNode(filePath) {
    const fileBuffer = fs.readFileSync(filePath);
    const pdfDoc = await PDFDocument.load(fileBuffer, { ignoreEncryption: true });
    const totalPages = pdfDoc.getPageCount();
    const blankPages = [];
    const colorPages = [];

    for (let idx = 0; idx < totalPages; idx++) {
        const pageNum = idx + 1;
        const page = pdfDoc.getPage(idx);

        // Check XObjects in page Resources (images/forms protect against false blank deletion)
        let resourceXObjCount = 0;
        try {
            const res = page.node.Resources ? page.node.Resources() : null;
            const xObj = res ? res.get(PDFName.of('XObject')) : null;
            const resolvedXObj = xObj instanceof PDFRef ? pdfDoc.context.lookup(xObj) : xObj;
            if (resolvedXObj && typeof resolvedXObj.keys === 'function') {
                resourceXObjCount = resolvedXObj.keys().length;
            }
        } catch (_) {}

        const streams = collectStreamStrings(page.node.Contents(), pdfDoc.context);
        const combined = streams.join('\n');
        const stats = extractTextAndOps(combined);

        const lowerText = stats.cleanText.toLowerCase();
        const hasImagesOrForms = stats.xObjCalls > 0 || stats.inlineImgs > 0 || resourceXObjCount > 0;
        const hasDiagramsOrSignatures = stats.pathOps >= 4;
        const hasHexText = stats.hexTextOps > 0;
        const charLen = stats.cleanText.replace(/\s+/g, '').length;

        const isExplicitPlaceholder =
            (lowerText.includes('intentionally') && lowerText.includes('blank')) ||
            ['blank', 'blank page', 'page left blank', 'notes', 'notes:', 'memo'].includes(lowerText);

        // Detect potential RGB/CMYK non-gray color operators in content stream
        const hasColorOps = /\b(?:rg|RG|k|K|sc|SC|scn|SCN)\b/.test(combined);
        colorPages.push({
            page: pageNum,
            hasColor: hasColorOps && !isExplicitPlaceholder && (charLen > 0 || hasImagesOrForms),
            colorPixelPercent: hasColorOps ? 5.0 : 0
        });

        if (isExplicitPlaceholder && !hasImagesOrForms && !hasDiagramsOrSignatures) {
            blankPages.push({
                page: pageNum,
                kind: 'near_blank',
                confidence: 0.92,
                inkCoveragePercent: 0.1,
                reason: `Near-blank placeholder text detected ("${stats.cleanText.slice(0, 40)}")`
            });
        } else if (streams.length === 0 || (charLen === 0 && !hasHexText && !hasImagesOrForms && stats.pathOps === 0)) {
            blankPages.push({
                page: pageNum,
                kind: 'completely_blank',
                confidence: 1.0,
                inkCoveragePercent: 0,
                reason: 'Completely blank page with no text, images, or drawings.'
            });
        } else if (charLen > 0 && charLen <= 6 && !hasHexText && !hasImagesOrForms && !hasDiagramsOrSignatures) {
            blankPages.push({
                page: pageNum,
                kind: 'near_blank',
                confidence: 0.85,
                inkCoveragePercent: 0.08,
                reason: `Near-blank page with minimal text (${charLen} chars, e.g. stray header/page number).`
            });
        }
    }

    const colorPageCount = colorPages.filter(p => p.hasColor).length;
    const bwPageCount = Math.max(0, totalPages - colorPageCount);
    const recommendations = [];
    if (blankPages.length > 0) {
        recommendations.push({
            type: 'BLANK_EXCLUSION',
            title: `Remove ${blankPages.length} Potentially Empty ${blankPages.length === 1 ? 'Page' : 'Pages'}`,
            description: `Detected empty/near-blank ${blankPages.length === 1 ? 'page' : 'pages'}: Page ${blankPages.map(b => b.page).join(', ')}. Review and confirm before printing.`,
            affectedPages: blankPages.map(b => b.page),
            estimatedSavings: blankPages.length * 2,
            action: 'REVIEW_BLANK_PAGES'
        });
    }

    return {
        status: 'completed',
        analyzerEngine: 'node-pdf-lib',
        totalPages,
        colorPageCount,
        bwPageCount,
        blankPages,
        duplicateGroups: [],
        qualityIssues: [],
        rotationIssues: [],
        skewIssues: [],
        marginWarnings: [],
        colorPages,
        recommendations
    };
}

/**
 * Execute Python document analyzer
 */
const runPythonAnalysis = (filePath, previewDir) => {
    return new Promise((resolve) => {
        const scriptPath = path.join(__dirname, '../../scripts/analyze_document.py');

        const tryRun = (commands) => {
            if (commands.length === 0) {
                return resolve(null);
            }

            const { cmd, extraArgs } = commands[0];
            const args = [...extraArgs, scriptPath, filePath];
            if (previewDir) args.push(previewDir);

            execFile(cmd, args, { maxBuffer: 10 * 1024 * 1024 }, (err, stdout) => {
                if (err) {
                    return tryRun(commands.slice(1));
                }
                try {
                    const parsed = JSON.parse(stdout);
                    if (parsed.error) {
                        console.warn('[Document Service] Python analyzer returned error:', parsed.error);
                        return resolve(null);
                    }
                    resolve(parsed);
                } catch (_) {
                    tryRun(commands.slice(1));
                }
            });
        };

        tryRun([
            { cmd: 'py', extraArgs: ['-3.14'] },
            { cmd: 'py', extraArgs: ['-3'] },
            { cmd: 'python', extraArgs: [] },
            { cmd: 'python3', extraArgs: [] }
        ]);
    });
};

const processDocument = async (documentId) => {
    try {
        const doc = await Document.findByIdAndUpdate(
            documentId,
            { processingStatus: 'processing', 'analysis.status': 'analyzing' },
            { returnDocument: 'after' }
        ).select('+fileData');
        if (!doc) throw new Error('Document not found');

        const filePath = path.join(__dirname, '../../uploads', doc.storageKeyOriginal);
        if (!fs.existsSync(filePath) && doc.fileData && doc.fileData.length > 0) {
            fs.mkdirSync(path.dirname(filePath), { recursive: true });
            fs.writeFileSync(filePath, doc.fileData);
        }
        const previewDir = path.join(__dirname, '../../uploads/previews', documentId.toString());

        if (doc.mimeType === 'application/pdf') {
            let analysisResult = await runPythonAnalysis(filePath, previewDir);
            if (!analysisResult || analysisResult.status !== 'completed') {
                try {
                    analysisResult = await analyzePdfWithNode(filePath);
                } catch (nodeErr) {
                    console.warn('[Document Service] Node PDF stream analysis fallback notice:', nodeErr.message);
                    analysisResult = null;
                }
            }

            let pageCount = 1;
            let qualityFlags = [];

            if (analysisResult && analysisResult.status === 'completed') {
                pageCount = analysisResult.totalPages;
                // Normalize blankPage kind field
                if (Array.isArray(analysisResult.blankPages)) {
                    analysisResult.blankPages = analysisResult.blankPages.map(b => ({
                        ...b,
                        kind: b.kind || ((b.inkCoveragePercent || 0) === 0 && (b.confidence || 1) >= 0.99 ? 'completely_blank' : 'near_blank')
                    }));
                }

                if (analysisResult.blankPages?.length > 0) qualityFlags.push('blank_pages_detected');
                if (analysisResult.duplicateGroups?.length > 0) qualityFlags.push('duplicate_pages_detected');
                if (analysisResult.qualityIssues?.length > 0) qualityFlags.push('low_res_detected');
                if (analysisResult.rotationIssues?.length > 0) qualityFlags.push('rotation_detected');
                if (analysisResult.marginWarnings?.length > 0) qualityFlags.push('margin_warnings');

                if (!Array.isArray(analysisResult.recommendations)) {
                    analysisResult.recommendations = [];
                }
                if (
                    pageCount > printConfig.DUPLEX_RECOMMENDATION_THRESHOLD &&
                    !analysisResult.recommendations.some(r => r.type === 'DOUBLE_SIDED')
                ) {
                    analysisResult.recommendations.push({
                        type: 'DOUBLE_SIDED',
                        title: 'Save on your printing!',
                        description: `Your document contains ${pageCount} pages. Choosing double-sided printing can reduce paper usage and may lower your printing cost.`,
                        affectedPages: [],
                        estimatedSavings: 0,
                        action: 'SWITCH_TO_DOUBLE_SIDED'
                    });
                }

                await Document.findByIdAndUpdate(documentId, {
                    pageCount,
                    processingStatus: 'completed',
                    qualityFlags,
                    analysis: {
                        ...analysisResult,
                        blankPageDecision: {
                            decision: 'pending',
                            removedPages: []
                        },
                        analyzedAt: new Date(),
                        status: 'completed'
                    }
                });
                console.log(`[Document Service] Analyzed ${doc.originalFilename}: ${pageCount} pages, ${analysisResult.blankPages?.length || 0} empty-page candidates.`);
            } else {
                // Safe last-resort fallback: count pages via pdf-lib and allow continuing with original PDF
                const fileBuffer = fs.readFileSync(filePath);
                const pdfDoc = await PDFDocument.load(fileBuffer, { ignoreEncryption: true });
                pageCount = pdfDoc.getPageCount();

                await Document.findByIdAndUpdate(documentId, {
                    pageCount,
                    processingStatus: 'completed',
                    'analysis.status': 'failed',
                    'analysis.totalPages': pageCount,
                    'analysis.blankPages': [],
                    'analysis.blankPageDecision': { decision: 'keep', decidedAt: new Date(), removedPages: [] }
                });
                console.log(`[Document Service] Processed ${doc.originalFilename} (Fallback count only): ${pageCount} pages.`);
            }
        } else {
            await Document.findByIdAndUpdate(documentId, {
                pageCount: 1,
                processingStatus: 'completed',
                'analysis.status': 'completed',
                'analysis.totalPages': 1,
                'analysis.blankPages': []
            });
            console.log(`[Document Service] Processed ${doc.originalFilename} (Defaulted to 1 page).`);
        }
    } catch (error) {
        console.error(`[Document Service] Error processing document ${documentId}:`, error.message);
        await Document.findByIdAndUpdate(documentId, {
            processingStatus: 'completed',
            'analysis.status': 'failed',
            'analysis.blankPages': []
        }).catch(() => {});
    }
};

module.exports = { processDocument, analyzePdfWithNode };
