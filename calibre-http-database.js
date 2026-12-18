const {
    fetchBooksFromCalibre,
    fetchCalibreBookMetadata,
    fetchCalibreBookCount
} = require('./services/calibre-opds');
const { Pool } = require('pg');
const path = require('path');
require('dotenv').config();

let summaryPool = null;
if (process.env.DATABASE_URL) {
    summaryPool = new Pool({
        connectionString: process.env.DATABASE_URL,
        ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false
    });
}

// Fallback: salva nell'AI store se PostgreSQL non disponibile
const aiChatStore = (function() {
    try { return require('./services/ai-chat-store')(path.resolve(__dirname, '..', 'data', 'ai-chat.sqlite')); } catch { return null; }
})();

async function saveBookSummary(bookId, summaryText) {
    const id = String(bookId || '');
    if (!/^\d+$/.test(id)) throw new Error('ID libro non valido');
    const book = getReadBooks().find(b => String(b.calibre_id) === id);
    if (!book) throw new Error('Libro non trovato');
    // PostgreSQL prima, fallback AI store
    if (summaryPool) {
        const sql = 'INSERT INTO read_books (calibre_id, summary) VALUES ($1, $2) ON CONFLICT (calibre_id) DO UPDATE SET summary = $2';
        await summaryPool.query(sql, [id, summaryText]);
    } else if (aiChatStore) {
        aiChatStore.saveBookSummary(id, book.title, summaryText, [], 'manual');
    } else {
        throw new Error('Nessun database disponibile per salvare il riassunto');
    }
    book.summary = summaryText;
    return book.summary;
}

async function getBookSummary(bookId) {
    const id = String(bookId || '');
    const book = getReadBooks().find(b => String(b.calibre_id) === id);
    if (!book || !book.summary) {
        if (aiChatStore) {
            const summary = aiChatStore.getBookSummary(id);
            if (summary && summary.summary) return summary.summary;
        }
        return null;
    }
    return book.summary;
}
let totalBooks = null;
let books = null;
const detailsRequests = new Map();
let lastRefreshAt = 0;
let refreshInFlight = null;
const refreshIntervalMs = Math.max(
    5000,
    Number.parseInt(process.env.CALIBRE_REFRESH_INTERVAL_MS, 10) || 60000
);

function mapBook(book) {
    return {
        id: book.uuid,
        calibre_id: book.id,
        title: book.title,
        authors: book.authors,
        tags: book.tags,
        publisher: book.publisher,
        published_date: book.published_date,
        isbn: book.isbn,
        description: book.description,
        page_count: book.page_count,
        language: book.language,
        cover_url: book.cover_url,
        last_modified: book.last_modified,
        read_at: book.read_at,
        reading_order: book.reading_order,
        status: book.status,
        rating: book.rating ? Math.round(book.rating / 2) : null,
        identifiers: book.identifiers
    };
}

async function refreshBooks(force = true) {
    if (!force && books && Date.now() - lastRefreshAt < refreshIntervalMs) {
        return books;
    }
    if (refreshInFlight) return refreshInFlight;

    refreshInFlight = Promise.all([
        fetchBooksFromCalibre(),
        fetchCalibreBookCount()
    ]).then(([fetchedBooks, fetchedTotalBooks]) => {
        books = fetchedBooks.map(mapBook);
        totalBooks = fetchedTotalBooks;
        lastRefreshAt = Date.now();
        detailsRequests.clear();
        return books;
    }).finally(() => {
        refreshInFlight = null;
    });
    return refreshInFlight;
}

async function ensureFreshBooks() {
    return refreshBooks(false);
}

async function getBookDetails(bookId) {
    const id = String(bookId || '');
    if (!/^\d+$/.test(id)) throw new Error('ID libro Calibre non valido');

    const book = getReadBooks().find(item => String(item.calibre_id) === id);
    if (!book) throw new Error('Libro non trovato nel catalogo Calibre');

    if (!detailsRequests.has(id)) {
        const request = fetchCalibreBookMetadata(id)
            .then(metadata => {
                const description = metadata?.comments ?? metadata?.description ?? null;
                const rating = Number(metadata?.rating);
                const identifiers = metadata?.identifiers || {};
                const isbn = identifiers.isbn ?? identifiers.ISBN ?? null;

                if (typeof description === 'string' && description.trim()) book.description = description;
                if (typeof metadata?.publisher === 'string' && metadata.publisher.trim()) {
                    book.publisher = metadata.publisher;
                }
                if (Number.isFinite(rating) && rating > 0) book.rating = Math.round(rating / 2);
                if (typeof isbn === 'string' && isbn.trim()) book.isbn = isbn;

                return {
                    description: book.description,
                    publisher: book.publisher,
                    rating: book.rating,
                    isbn: book.isbn
                };
            })
            .finally(() => {
                detailsRequests.delete(id);
            });
        detailsRequests.set(id, request);
    }

    return detailsRequests.get(id);
}

async function getBookDescription(bookId) {
    const details = await getBookDetails(bookId);
    return details.description;
}

function getReadBooks() {
    if (!books) throw new Error('I libri Calibre non sono ancora stati caricati');
    return books;
}

function countValues(values) {
    const counts = new Map();
    for (const value of values) {
        if (value) counts.set(value, (counts.get(value) || 0) + 1);
    }
    return [...counts.entries()]
        .sort((left, right) => right[1] - left[1] || String(left[0]).localeCompare(String(right[0])));
}

function getStats() {
    const readBooks = getReadBooks();
    // Separa autori multipli (es. "Robert Jordan & Brandon Sanderson") in voci singole
    const splitAuthors = (authors) => {
        const result = [];
        for (const author of authors || []) {
            const parts = String(author).split(/\s*&\s*/);
            for (const part of parts) {
                const trimmed = part.trim();
                if (trimmed) result.push(trimmed);
            }
        }
        return result;
    };
    const allAuthors = readBooks.flatMap(book => splitAuthors(book.authors));
    const authors = countValues(allAuthors);
    const authorLastReadDates = new Map();
    const genres = countValues(readBooks.flatMap(book => book.tags || []));
    const years = countValues(readBooks
        .map(book => book.read_at && new Date(book.read_at).getFullYear())
        .filter(year => Number.isInteger(year)));
    const languages = countValues(readBooks.map(book => book.language));
    const ratingDistribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };

    for (const book of readBooks) {
        if (book.read_at) {
            for (const author of splitAuthors(book.authors)) {
                const currentDate = authorLastReadDates.get(author);
                const readTimestamp = Date.parse(book.read_at);
                const currentTimestamp = Date.parse(currentDate || '');
                if (Number.isFinite(readTimestamp)
                    && (!Number.isFinite(currentTimestamp) || readTimestamp > currentTimestamp)) {
                    authorLastReadDates.set(author, book.read_at);
                }
            }
        }
        if (Number.isInteger(book.rating) && book.rating >= 1 && book.rating <= 5) {
            ratingDistribution[book.rating]++;
        }
    }

    return {
        total_books: totalBooks,
        read_books: readBooks.length,
        percentage_read: totalBooks ? Math.round((readBooks.length / totalBooks) * 100) : 0,
        top_authors: authors.map(([author, count]) => [author, count, authorLastReadDates.get(author) || null]),
        top_genres: genres.map(([genre, count]) => [genre, count]),
        rating_distribution: ratingDistribution,
        total_authors: authors.length,
        year_distribution: years.map(([year, count]) => [year, count]),
        language_distribution: languages.slice(0, 10).map(([language, count]) => [language, count])
    };
}

function getAdvancedStats() {
    const stats = getStats();
    return {
        rating_distribution: Object.entries(stats.rating_distribution)
            .map(([rating, count]) => [Number(rating), count]),
        year_distribution: stats.year_distribution,
        language_distribution: stats.language_distribution,
        top_genres: stats.top_genres.slice(0, 15)
    };
}

function searchBooks(query) {
    const term = String(query || '').toLocaleLowerCase();
    return getReadBooks()
        .filter(book => [book.title, ...(book.authors || [])]
            .some(value => String(value || '').toLocaleLowerCase().includes(term)))
        .slice(0, 100);
}

async function initializeDatabase() {
    const loadedBooks = await refreshBooks();
    console.log(`✅ Connesso al server Calibre via HTTP (${loadedBooks.length} libri letti)`);
    return true;
}

module.exports = {
    initializeDatabase,
    refreshBooks,
    ensureFreshBooks,
    getReadBooks,
    getBookDetails,
    getBookDescription,
    getStats,
    getAdvancedStats,
    searchBooks,
    saveBookSummary,
    getBookSummary,
    getCoverPath: () => null
};
