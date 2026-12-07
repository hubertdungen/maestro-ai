import errno
import pathlib
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import maestro_queue as Q
import maestro_web as web


class WorkerPersistenceFailureTests(unittest.TestCase):
    def test_worker_does_not_hang_running_when_save_chat_fails(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            q_path = pathlib.Path(tmpdir) / "turn-queue.json"
            queue = Q.TurnQueue(q_path)
            task, _ = queue.add({"id": "chat-enospc", "text": "test"})
            queue.update(task["id"], status="running")

            jobs = {}
            chat = {"id": "chat-enospc", "messages": [{"role": "user", "text": "test", "turn_id": task["id"]}]}
            plan = {
                "domain": "Pavilion-NAS",
                "dimension": "Média",
                "agents": ["DeepSeek Flash CLI"],
                "exec_engine": "deepseek",
                "exec_engine_name": "DeepSeek Flash CLI",
                "turn_id": task["id"],
                "read_only": True,
            }
            fake_res = {
                "rc": 1,
                "text": "dsh: ENOSPC: no space left on device, write",
                "agent_used": "Motor · DeepSeek Flash CLI",
                "elapsed_s": 0.1,
                "plan": dict(plan),
                "tools": [],
            }

            with patch.object(web, "TURN_QUEUE", queue), \
                 patch.object(web, "ACTIVE_JOBS", jobs), \
                 patch.object(web, "load_chat", return_value=chat), \
                 patch.object(web, "execute_agent_turn", return_value=fake_res), \
                 patch.object(web, "save_chat", side_effect=OSError(errno.ENOSPC, "No space left on device")), \
                 patch.object(queue, "save", side_effect=OSError(errno.ENOSPC, "No space left on device")):
                web.start_async_chat_job(chat, "deepseek", "prompt", "test", tmpdir, [], plan, "nas")
                deadline = time.time() + 5
                while time.time() < deadline and jobs[task["id"]]["status"] == "running":
                    time.sleep(0.02)

            job = jobs[task["id"]]
            self.assertEqual(job["status"], "failed")
            self.assertIsNotNone(job.get("finished_at"))
            self.assertIsNone(job.get("proc"))
            cur = next(t for t in queue.tasks if t["id"] == task["id"])
            self.assertEqual(cur["status"], "interrupted")

    def test_save_cleans_up_tmp_file_on_write_error(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            q_path = pathlib.Path(tmpdir) / "turn-queue.json"
            queue = Q.TurnQueue(q_path)
            queue.tasks = [{"id": "1", "status": "queued"}]
            with patch("pathlib.Path.write_text", side_effect=OSError(errno.ENOSPC, "No space left on device")):
                with self.assertRaises(OSError):
                    queue.save()
            self.assertFalse(q_path.with_suffix(".tmp").exists())


if __name__ == "__main__":
    unittest.main()
