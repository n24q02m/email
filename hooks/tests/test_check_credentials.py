import unittest
from unittest.mock import patch
import json
import io
import os
import importlib.util

# Load the hook module
hook_path = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..", "check-credentials.py")
)
spec = importlib.util.spec_from_file_location("check_credentials", hook_path)
check_credentials = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check_credentials)


class TestCheckCredentials(unittest.TestCase):

    @patch.dict(os.environ, {"EMAIL_CREDENTIALS": "some_creds"}, clear=True)
    def test_is_configured_env(self):
        self.assertTrue(check_credentials._is_configured())

    @patch.dict(os.environ, {}, clear=True)
    @patch("os.path.exists")
    @patch("os.path.expanduser")
    def test_is_configured_file(self, mock_expanduser, mock_exists):
        mock_expanduser.return_value = "/home/user"
        # Mocking exists to return True only for the home config path
        mock_exists.side_effect = lambda p: p == "/home/user/.config/mcp/config.enc"
        self.assertTrue(check_credentials._is_configured())

    @patch.dict(
        os.environ, {"EMAIL_USER": "a@b.c", "EMAIL_APP_PASSWORD": "pw"}, clear=True
    )
    def test_is_configured_user_and_app_password(self):
        self.assertTrue(check_credentials._is_configured())

    @patch.dict(os.environ, {"EMAIL_USER": "a@b.c"}, clear=True)
    @patch("os.path.exists", return_value=False)
    def test_user_without_app_password_not_configured(self, mock_exists):
        self.assertFalse(check_credentials._is_configured())

    @patch.dict(os.environ, {}, clear=True)
    @patch("os.path.exists")
    @patch("os.path.expanduser")
    def test_is_configured_outlook_tokens(self, mock_expanduser, mock_exists):
        mock_expanduser.return_value = "/home/user"
        # Tokens saved by `email auth outlook` live in ~/.email/tokens.json
        mock_exists.side_effect = lambda p: p == "/home/user/.email/tokens.json"
        self.assertTrue(check_credentials._is_configured())

    @patch.dict(os.environ, {}, clear=True)
    @patch("os.path.exists")
    @patch("os.path.expanduser")
    def test_is_configured_pre_rename_outlook_tokens(self, mock_expanduser, mock_exists):
        # A token file from before the rename is copied forward on startup; the hook
        # still accepts it so an install that has not restarted yet is not nagged.
        mock_expanduser.return_value = "/home/user"
        mock_exists.side_effect = lambda p: p == "/home/user/.better-email-mcp/tokens.json"
        self.assertTrue(check_credentials._is_configured())

    @patch.dict(os.environ, {"CLAUDE_PLUGIN_OPTION_EMAIL_CREDENTIALS": "opt_creds"}, clear=True)
    def test_is_configured_plugin_option_env(self):
        self.assertTrue(check_credentials._is_configured())

    @patch.dict(
        os.environ,
        {
            "CLAUDE_PLUGIN_OPTION_EMAIL_USER": "a@b.c",
            "CLAUDE_PLUGIN_OPTION_EMAIL_APP_PASSWORD": "pw",
        },
        clear=True,
    )
    def test_is_configured_plugin_option_user_and_app_password(self):
        self.assertTrue(check_credentials._is_configured())

    @patch.dict(os.environ, {}, clear=True)
    @patch("os.path.exists")
    @patch("os.path.expanduser")
    def test_is_configured_n24q02m_default_store(self, mock_expanduser, mock_exists):
        mock_expanduser.return_value = "/home/user"
        mock_exists.side_effect = lambda p: p == "/home/user/.n24q02m/email/accounts.toml"
        self.assertTrue(check_credentials._is_configured())

    @patch.dict(os.environ, {"N24Q02M_HOME": "/custom/n24"}, clear=True)
    @patch("os.path.exists")
    def test_is_configured_n24q02m_home_env(self, mock_exists):
        mock_exists.side_effect = lambda p: p == "/custom/n24/email/config.json"
        self.assertTrue(check_credentials._is_configured())

    @patch.dict(os.environ, {"EMAIL_PROFILE": "work"}, clear=True)
    @patch("os.path.exists")
    @patch("os.path.expanduser")
    def test_named_profile_ignores_default_and_legacy_stores(
        self, mock_expanduser, mock_exists
    ):
        mock_expanduser.return_value = "/home/user"
        mock_exists.side_effect = lambda p: p in {
            "/home/user/.n24q02m/email/accounts.toml",
            "/home/user/.email/tokens.json",
            "/home/user/.better-email-mcp/tokens.json",
            "/home/user/.config/mcp/config.enc",
        }
        self.assertFalse(check_credentials._is_configured())

    @patch.dict(os.environ, {"EMAIL_PROFILE": "work"}, clear=True)
    @patch("os.path.exists")
    @patch("os.path.expanduser")
    def test_named_profile_configured_in_profile_store(
        self, mock_expanduser, mock_exists
    ):
        mock_expanduser.return_value = "/home/user"
        mock_exists.side_effect = (
            lambda p: p == "/home/user/.n24q02m/email/profiles/work/accounts.toml"
        )
        self.assertTrue(check_credentials._is_configured())

    @patch.dict(
        os.environ,
        {"N24Q02M_HOME": "/custom/n24", "EMAIL_PROFILE": "work"},
        clear=True,
    )
    @patch("os.path.exists")
    def test_named_profile_with_n24q02m_home_env(self, mock_exists):
        mock_exists.side_effect = lambda p: p == "/custom/n24/email/config.json"
        self.assertFalse(check_credentials._is_configured())

        mock_exists.side_effect = (
            lambda p: p == "/custom/n24/email/profiles/work/config.json"
        )
        self.assertTrue(check_credentials._is_configured())

    @patch.dict(os.environ, {"HULL_PROFILE": "staging"}, clear=True)
    @patch("os.path.exists")
    @patch("os.path.expanduser")
    def test_hull_profile_fallback_and_email_profile_precedence(
        self, mock_expanduser, mock_exists
    ):
        mock_expanduser.return_value = "/home/user"
        mock_exists.side_effect = (
            lambda p: p == "/home/user/.n24q02m/email/profiles/staging/accounts.toml"
        )
        self.assertTrue(check_credentials._is_configured())

        with patch.dict(
            os.environ,
            {"HULL_PROFILE": "staging", "EMAIL_PROFILE": "work"},
            clear=True,
        ):
            self.assertFalse(check_credentials._is_configured())

    @patch("os.path.exists", return_value=True)
    def test_invalid_profile_fails_closed(self, _mock_exists):
        for bad_profile in ("../escape", ".", "bad/slash"):
            with patch.dict(
                os.environ,
                {"EMAIL_PROFILE": bad_profile, "EMAIL_CREDENTIALS": "some_creds"},
                clear=True,
            ):
                self.assertFalse(check_credentials._is_configured(), bad_profile)

    @patch.dict(os.environ, {}, clear=True)
    @patch("os.path.exists")
    def test_not_configured(self, mock_exists):
        mock_exists.return_value = False
        self.assertFalse(check_credentials._is_configured())

    @patch("sys.stdin", io.StringIO(json.dumps({"tool_name": "any_tool__setup"})))
    @patch("sys.exit", side_effect=SystemExit)
    def test_main_exempt_tool(self, mock_exit):
        with self.assertRaises(SystemExit):
            check_credentials.main()
        mock_exit.assert_called_with(0)

    @patch.dict(os.environ, {}, clear=True)
    @patch("os.path.exists")
    @patch("sys.stdin", io.StringIO(json.dumps({"tool_name": "send_email"})))
    @patch("sys.exit", side_effect=SystemExit)
    @patch("sys.stdout", new_callable=io.StringIO)
    def test_main_not_configured_hint(self, mock_stdout, mock_exit, mock_exists):
        mock_exists.return_value = False
        with self.assertRaises(SystemExit):
            check_credentials.main()

        mock_exit.assert_called_with(0)
        output = json.loads(mock_stdout.getvalue())
        self.assertIn("message", output)
        self.assertTrue(
            output["message"].startswith("email: credentials not yet configured"),
            output["message"],
        )

    @patch.dict(os.environ, {"EMAIL_CREDENTIALS": "some_creds"}, clear=True)
    @patch("sys.stdin", io.StringIO(json.dumps({"tool_name": "send_email"})))
    @patch("sys.exit", side_effect=SystemExit)
    def test_main_allowed(self, mock_exit):
        with self.assertRaises(SystemExit):
            check_credentials.main()
        mock_exit.assert_called_with(0)

    @patch("sys.stdin", io.StringIO("invalid json"))
    @patch("sys.exit", side_effect=SystemExit(2))
    @patch("sys.stdout", new_callable=io.StringIO)
    def test_main_invalid_json(self, mock_stdout, mock_exit):
        with self.assertRaises(SystemExit) as cm:
            check_credentials.main()

        self.assertEqual(cm.exception.code, 2)
        mock_exit.assert_called_with(2)
        output = json.loads(mock_stdout.getvalue())
        self.assertEqual(output["decision"], "block")
        self.assertIn(
            "Invalid input: payload must be a JSON dictionary", output["reason"]
        )

    @patch("sys.stdin", io.StringIO('["not a dict"]'))
    @patch("sys.exit", side_effect=SystemExit(2))
    @patch("sys.stdout", new_callable=io.StringIO)
    def test_main_not_dict_json(self, mock_stdout, mock_exit):
        with self.assertRaises(SystemExit) as cm:
            check_credentials.main()

        self.assertEqual(cm.exception.code, 2)
        mock_exit.assert_called_with(2)
        output = json.loads(mock_stdout.getvalue())
        self.assertEqual(output["decision"], "block")
        self.assertIn(
            "Invalid input: payload must be a JSON dictionary", output["reason"]
        )


if __name__ == "__main__":
    unittest.main()
