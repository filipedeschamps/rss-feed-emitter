import { Readable, pipeline } from 'node:stream';
import FeedParser from 'feedparser';
import FeedError from './FeedError.js';

/** @import FeedItem from './FeedItem.js' */

/**
 * Map of specially handled error codes
 * @type {Object}
 */
const RESPONSE_CODES = {
  OK: 200,
};

/**
 * This module manages automatically how many feed items
 * it will keep in memory, and basically it will have a
 * maximum history which is how many items the feed has
 * multiplied by this number below. So, if the feed have
 * 10 items, we will keep 30 items max in the history.
 * @type {number}
 */
const historyLengthMultiplier = 3;

/**
 * Default UserAgent string
 * Since static stuff doesn't work in older versions, keep using global const
 * @type {string}
 */
const DEFAULT_UA = 'Node/RssFeedEmitter (https://github.com/filipedeschamps/rss-feed-emitter)';

/**
 * Default time, in milliseconds, a feed request may take (connecting, headers
 * and body) before it is aborted. Without a limit, a server that stops
 * answering keeps the request open until the runtime gives up.
 * @type {number}
 */
const DEFAULT_TIMEOUT = 30000;

/**
 * Allowed mime types to allow fetching
 * @type {Array<string>}
 */
const ALLOWED_MIMES = ['text/html', 'application/xhtml+xml', 'application/xml', 'text/xml'];

/**
 * Storage object for properties of a feed
 * @class
 * @property {string} url Feed url
 * @property {FeedItem[]} items items currently retrieved from the feed
 * @property {number} refresh timeout between refreshes
 * @property {string} userAgent User Agent string to fetch the feed with
 * @property {number} [timeout] milliseconds before a feed request is aborted. Default 30000.
 * @property {string} eventName event name to use when emitting this feed
 */
class Feed {
  /**
   * Create a feed
   * @param {Feed} data object with feed data
   */
  constructor(data) {
    /**
     * Array of item
     * @type {FeedItem[]}
     */
    this.items; // eslint-disable-line no-unused-expressions

    /**
     * Feed url for retrieving feed items
     * @type {string}
     */
    this.url; // eslint-disable-line no-unused-expressions

    /**
     * Duration between feed refreshes
     * @type {number}
     */
    this.refresh; // eslint-disable-line no-unused-expressions

    /**
     * If the user has specified a User Agent
     * we will use that as the 'user-agent' header when
     * making requests, otherwise we use the default option.
     * @type {string}
     */
    this.userAgent; // eslint-disable-line no-unused-expressions

    /**
     * Milliseconds a feed request may take before it is aborted
     * @type {number}
     */
    this.timeout; // eslint-disable-line no-unused-expressions

    /**
     * event name for this feed to emit when a new item becomes available
     * @type {string}
     */
    this.eventName; // eslint-disable-line no-unused-expressions

    /**
     * Maximum history length
     * @type {number}
     */
    this.maxHistoryLength; // eslint-disable-line no-unused-expressions

    /**
     * Track first load failing so skipFirstLoad can be honored on the first passing load
     * @type {boolean}
     */
    this.failedFirstLoad = true;

    ({
      items: this.items, url: this.url, refresh: this.refresh, userAgent: this.userAgent,
      eventName: this.eventName, timeout: this.timeout,
    } = data);

    if (!this.items) this.items = [];
    if (!this.url) throw new TypeError('missing required field `url`');
    if (!this.refresh) this.refresh = 60000;
    if (!this.userAgent) this.userAgent = DEFAULT_UA;
    if (!this.timeout) this.timeout = DEFAULT_TIMEOUT;
    if (!this.eventName) this.eventName = 'new-item';
  }

  /**
   * Given a feed and item, try to find
   * it inside the feed item list. We will use
   * this to see if there's already an item inside
   * the feed item list. If there is, we know it's
   * not a new item.
   * @public
   * @param {FeedItem} item item specifics
   * @returns {FeedItem}      the matched element
   */
  findItem(item) {
    return this.items.find((entry) => {
      // if feed is RSS 2.x, check existence of 'guid'
      if (item.guid) return entry.guid === item.guid;
      // if feed is Atom 1.x, check existence of 'id'
      if (item.id) return entry.id === item.id;
      // default object with 'link' and 'title'
      return entry.link === item.link && entry.title === item.title;
    });
  }

  /**
   * Update the maximum history length based on the length of a feed retrieval
   * @public
   * @param  {FeedItem[]} newItems new list of items to base the history length on
   */
  updateHxLength(newItems) {
    this.maxHistoryLength = newItems.length * historyLengthMultiplier;
  }

  /**
   * Add an item to the feed
   * @public
   * @param {FeedItem} item Feed item. Indeterminant structure.
   */
  addItem(item) {
    this.items.push(item);
    this.items = this.items.slice(this.items.length - this.maxHistoryLength, this.items.length);
  }

  /**
   * Fetch the data for this feed
   * @public
   * @returns {Promise<FeedItem[]>} array of new feed items
   */
  fetchData() {
    return new Promise((resolve) => {
      const items = [];
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        resolve(items);
      };

      const feedparser = new FeedParser();
      feedparser.on('readable', () => {
        let item = feedparser.read();
        while (item) {
          // feedparser shares a single meta object across items and keeps
          // mutating it while parsing, so each item gets its own copy
          item.meta = { ...item.meta, link: this.url };
          items.push(item);
          item = feedparser.read();
        }
      });
      feedparser.on('error', () => {
        // pipeline() re-emits the same failure while tearing the streams down
        if (settled) return;
        this.handleError(new FeedError(`Cannot parse ${this.url} XML`, 'invalid_feed', this.url));
        settle();
      });
      feedparser.on('end', settle);

      this.get(feedparser).then((ok) => {
        if (!ok) settle();
      });
    });
  }

  /**
   * Perform the feed request and pipe the response body into the parser
   * @private
   * @param  {FeedParser} feedparser feedparser instance to use for parsing a retrieved feed
   * @returns {Promise<boolean>} whether the response body was handed to the parser
   */
  async get(feedparser) {
    let res;
    try {
      res = await fetch(this.url, {
        headers: {
          'user-agent': this.userAgent,
          accept: ALLOWED_MIMES.join(','),
        },
        signal: AbortSignal.timeout(this.timeout),
      });
    } catch {
      this.handleError(new FeedError(`Cannot connect to ${this.url}`, 'fetch_url_error', this.url));
      return false;
    }

    if (res.status !== RESPONSE_CODES.OK) {
      // drain the body so the underlying connection can be reused
      await res.arrayBuffer().catch(() => {});
      this.handleError(new FeedError(`This URL returned a ${res.status} status code`, 'fetch_url_error', this.url));
      return false;
    }

    // pipeline forwards body stream failures to the parser's error handler
    pipeline(Readable.fromWeb(res.body), feedparser, () => {});
    return true;
  }

  /**
   * Handle errors inside the feed retrieval process
   * @param  {Error} error error to be handled
   * @private
   */
  handleError(error) {
    if (this.handler) {
      this.handler.handle(error);
    } else {
      throw error;
    }
  }

  /**
   * Destroy feed
   * @public
   */
  destroy() {
    clearInterval(this.interval);
    delete this.interval;
  }
}

export default Feed;
