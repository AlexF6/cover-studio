use std::cell::UnsafeCell;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

struct RingStorage {
    buffer: Box<[UnsafeCell<f32>]>,
    capacity: usize,
    head: AtomicUsize,
    tail: AtomicUsize,
}

// Seguro para SPSC: un único productor escribe celdas libres antes de avanzar `head`,
// y un único consumidor lee celdas ocupadas antes de avanzar `tail`.
unsafe impl Sync for RingStorage {}

/// Extremo de escritura (hilo de audio en tiempo real, sin locks ni allocations).
pub struct AudioRingProducer {
    storage: Arc<RingStorage>,
}

/// Extremo de lectura (hilo de escritura en disco o analizador de pitch en vivo).
pub struct AudioRingConsumer {
    storage: Arc<RingStorage>,
}

/// Crea un búfer circular SPSC lock-free con capacidad fija de `capacity` muestras `f32`.
pub fn create_audio_ring_buffer(capacity: usize) -> (AudioRingProducer, AudioRingConsumer) {
    let cap = capacity.max(2);
    let mut vec = Vec::with_capacity(cap);
    for _ in 0..cap {
        vec.push(UnsafeCell::new(0.0));
    }

    let storage = Arc::new(RingStorage {
        buffer: vec.into_boxed_slice(),
        capacity: cap,
        head: AtomicUsize::new(0),
        tail: AtomicUsize::new(0),
    });

    (
        AudioRingProducer {
            storage: Arc::clone(&storage),
        },
        AudioRingConsumer { storage },
    )
}

impl AudioRingProducer {
    /// Escribe tantas muestras como quepan sin bloquear; devuelve cuántas se escribieron.
    pub fn push_slice(&mut self, samples: &[f32]) -> usize {
        let cap = self.storage.capacity;
        let head = self.storage.head.load(Ordering::Relaxed);
        let tail = self.storage.tail.load(Ordering::Acquire);

        let used = head.wrapping_sub(tail);
        let free = cap - 1 - used;
        let to_write = samples.len().min(free);

        for (i, &sample) in samples.iter().take(to_write).enumerate() {
            let idx = (head + i) % cap;
            unsafe {
                *self.storage.buffer[idx].get() = sample;
            }
        }

        self.storage
            .head
            .store(head.wrapping_add(to_write), Ordering::Release);
        to_write
    }
}

impl AudioRingConsumer {
    /// Lee hasta `out.len()` muestras disponibles sin bloquear; devuelve cuántas se leyeron.
    pub fn pop_slice(&mut self, out: &mut [f32]) -> usize {
        let cap = self.storage.capacity;
        let tail = self.storage.tail.load(Ordering::Relaxed);
        let head = self.storage.head.load(Ordering::Acquire);

        let available = head.wrapping_sub(tail);
        let to_read = out.len().min(available);

        for (i, slot) in out.iter_mut().take(to_read).enumerate() {
            let idx = (tail + i) % cap;
            unsafe {
                *slot = *self.storage.buffer[idx].get();
            }
        }

        self.storage
            .tail
            .store(tail.wrapping_add(to_read), Ordering::Release);
        to_read
    }

    pub fn available_samples(&self) -> usize {
        let head = self.storage.head.load(Ordering::Acquire);
        let tail = self.storage.tail.load(Ordering::Relaxed);
        head.wrapping_sub(tail)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_fifo_order_across_wraparound_and_respects_capacity() {
        let (mut prod, mut cons) = create_audio_ring_buffer(8);
        assert_eq!(prod.push_slice(&[1.0, 2.0, 3.0, 4.0, 5.0]), 5);
        assert_eq!(cons.available_samples(), 5);

        let mut out = [0.0f32; 3];
        assert_eq!(cons.pop_slice(&mut out), 3);
        assert_eq!(out, [1.0, 2.0, 3.0]);

        // Capacidad útil = 7 (1 slot centinela), quedan 2 ocupados -> caben 5
        assert_eq!(prod.push_slice(&[6.0, 7.0, 8.0, 9.0, 10.0, 11.0]), 5);

        let mut rest = [0.0f32; 8];
        let read = cons.pop_slice(&mut rest);
        assert_eq!(read, 7);
        assert_eq!(&rest[..7], &[4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0]);
    }
}
