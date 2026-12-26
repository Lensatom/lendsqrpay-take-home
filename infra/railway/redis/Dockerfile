# Redis only counts requests for rate limiting, so it needs no disk.
FROM redis:7-alpine
CMD ["redis-server", "--save", "", "--appendonly", "no", "--maxmemory", "64mb", "--maxmemory-policy", "volatile-lru"]
