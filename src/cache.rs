//! A small per-process cache with a time-to-live per entry (replaces the Java app's Caffeine caches).
//!
//! On Vercel every function instance has its own copy, so treat it as a best-effort speed-up, never as shared
//! state. Public read endpoints should also send `Cache-Control` so Vercel's CDN caches them across instances.

use std::collections::HashMap;
use std::hash::Hash;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Entries of `V` by key, each valid for its own TTL. `V` is cloned out on every hit.
pub struct TtlCache<K, V> {
    entries: Mutex<HashMap<K, (Instant, V)>>,
    max_entries: usize,
}

impl<K: Eq + Hash + Clone, V: Clone> TtlCache<K, V> {
    /// An empty cache holding at most `max_entries` (expired entries are dropped first when it is full).
    pub fn new(max_entries: usize) -> TtlCache<K, V> {
        TtlCache {
            entries: Mutex::new(HashMap::new()),
            max_entries: max_entries.max(1),
        }
    }

    /// The value while it has not expired.
    pub fn get(&self, key: &K) -> Option<V> {
        let mut map = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        let now = Instant::now();
        match map.get(key) {
            Some((expires, value)) if *expires > now => Some(value.clone()),
            Some(_) => {
                map.remove(key);
                None
            }
            None => None,
        }
    }

    /// Stores `value` for `ttl`.
    pub fn insert(&self, key: K, value: V, ttl: Duration) {
        let mut map = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        let now = Instant::now();
        if map.len() >= self.max_entries && !map.contains_key(&key) {
            map.retain(|_, entry| entry.0 > now);
            if map.len() >= self.max_entries {
                // Still full of live entries: drop the one closest to expiry.
                let oldest = map
                    .iter()
                    .min_by_key(|entry| (entry.1).0)
                    .map(|(k, _)| k.clone());
                if let Some(k) = oldest {
                    map.remove(&k);
                }
            }
        }
        map.insert(key, (now + ttl, value));
    }

    /// Forgets the key.
    pub fn remove(&self, key: &K) {
        let mut map = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        map.remove(key);
    }

    /// Forgets everything.
    pub fn clear(&self) {
        let mut map = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        map.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entries_expire() {
        let c: TtlCache<String, u32> = TtlCache::new(10);
        c.insert("a".to_string(), 1, Duration::from_secs(60));
        c.insert("b".to_string(), 2, Duration::from_millis(0));
        assert_eq!(c.get(&"a".to_string()), Some(1));
        assert_eq!(c.get(&"b".to_string()), None);
    }

    #[test]
    fn a_full_cache_evicts() {
        let c: TtlCache<u32, u32> = TtlCache::new(2);
        c.insert(1, 1, Duration::from_secs(10));
        c.insert(2, 2, Duration::from_secs(20));
        c.insert(3, 3, Duration::from_secs(30));
        assert_eq!(c.get(&1), None);
        assert_eq!(c.get(&3), Some(3));
    }
}
