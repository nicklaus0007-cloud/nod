use std::collections::VecDeque;
use std::sync::Mutex;
use tokio::sync::watch;
use uuid::Uuid;

struct State {
    active: usize,
    limit: usize,
    held: bool,
    waiting: VecDeque<(Uuid, bool)>,
}

pub struct Queue {
    state: Mutex<State>,
    wake: watch::Sender<()>,
}

pub struct Ticket<'a> {
    queue: &'a Queue,
    id: Uuid,
    running: bool,
}

impl Queue {
    pub fn new(limit: usize) -> Self {
        Self {
            state: Mutex::new(State { active: 0, limit: limit.clamp(1,16), held: false, waiting: VecDeque::new() }),
            wake: watch::channel(()).0,
        }
    }

    pub fn resize(&self, limit: usize) {
        self.state.lock().unwrap().limit = limit.clamp(1,16);
        self.wake.send_replace(());
    }

    /// Suspend les départs. Les transferts en cours continuent.
    pub fn hold(&self, held: bool) {
        self.state.lock().unwrap().held = held;
        self.wake.send_replace(());
    }

    /// Replace un fichier en attente : en tête des prioritaires, ou en fin de file.
    pub fn set_priority(&self, id: Uuid, priority: bool) {
        let mut s = self.state.lock().unwrap();
        let Some(at) = s.waiting.iter().position(|item| item.0 == id) else { return };
        s.waiting.remove(at);
        let position = if priority { s.waiting.iter().take_while(|item| item.1).count() } else { s.waiting.len() };
        s.waiting.insert(position, (id, priority));
        drop(s);
        self.wake.send_replace(());
    }

    pub async fn enter(&self, id: Uuid, priority: bool, cancel: &mut watch::Receiver<bool>) -> Option<Ticket<'_>> {
        let mut wake = self.wake.subscribe();
        let mut ticket = Ticket {queue: self, id, running: false};
        {
            let mut s = self.state.lock().unwrap();
            let position = if priority { s.waiting.iter().take_while(|item| item.1).count() }
                           else { s.waiting.len() };
            s.waiting.insert(position, (id, priority));
        }
        loop {
            if *cancel.borrow() { return None; }
            {
                let mut s = self.state.lock().unwrap();
                if !s.held && s.active < s.limit && s.waiting.front().is_some_and(|item| item.0 == id) {
                    s.waiting.pop_front();
                    s.active += 1;
                    ticket.running = true;
                    self.wake.send_replace(());
                    return Some(ticket);
                }
            }
            tokio::select! {
                _ = cancel.changed() => return None,
                _ = wake.changed() => {}
            }
        }
    }
}

impl Drop for Ticket<'_> {
    fn drop(&mut self) {
        let mut s = self.queue.state.lock().unwrap();
        if self.running { s.active -= 1; }
        else { s.waiting.retain(|(id,_)| *id != self.id); }
        self.queue.wake.send_replace(());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::task::Poll;

    #[tokio::test]
    async fn held_queue_waits_and_order_can_change() {
        let q = Queue::new(1);
        q.hold(true);
        let (_tx, rx) = watch::channel(false);
        let (mut a, mut b) = (rx.clone(), rx.clone());
        let late = Uuid::new_v4();
        let mut first = Box::pin(q.enter(Uuid::new_v4(), false, &mut a));
        let mut second = Box::pin(q.enter(late, false, &mut b));
        assert!(matches!(futures_util::poll!(&mut first), Poll::Pending));
        assert!(matches!(futures_util::poll!(&mut second), Poll::Pending));
        q.set_priority(late, true);
        q.hold(false);
        assert!(matches!(futures_util::poll!(&mut first), Poll::Pending));
        drop(second.await.unwrap());
        assert!(first.await.is_some());
    }

    #[tokio::test]
    async fn priority_and_resize_share_one_limit() {
        let q = Queue::new(1);
        let (_tx, mut rx) = watch::channel(false);
        let mut a = rx.clone();
        let mut b = rx.clone();
        let active = q.enter(Uuid::new_v4(),false,&mut rx).await.unwrap();
        let mut regular = Box::pin(q.enter(Uuid::new_v4(),false,&mut a));
        let mut urgent = Box::pin(q.enter(Uuid::new_v4(),true,&mut b));
        assert!(matches!(futures_util::poll!(&mut regular), Poll::Pending));
        assert!(matches!(futures_util::poll!(&mut urgent), Poll::Pending));
        q.resize(2);
        assert!(matches!(futures_util::poll!(&mut regular), Poll::Pending));
        let high = urgent.await.unwrap();
        q.resize(1);
        drop(active);
        assert!(matches!(futures_util::poll!(&mut regular), Poll::Pending));
        drop(high);
        assert!(regular.await.is_some());
    }
}
