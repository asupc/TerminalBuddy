use super::*;
use tokio::io::{split, DuplexStream, ReadHalf, WriteHalf};

type TestRpc = Rpc<ReadHalf<DuplexStream>, WriteHalf<DuplexStream>>;

fn pair() -> (TestRpc, TestRpc) {
    let (client, server) = tokio::io::duplex(4096);
    let (read, write) = split(client);
    let (peer_read, peer_write) = split(server);
    (Rpc::new(read, write), Rpc::new(peer_read, peer_write))
}

fn flow(owner: LoginOwner) -> Flow {
    Flow {
        id: "attempt".into(),
        owner,
        state: watch::Sender::new(LoginState::Starting),
        cancel: Notify::new(),
    }
}

async fn init(peer: &mut TestRpc, kind: &str) -> Value {
    let initialize = peer.read().await.unwrap();
    assert_eq!(initialize["method"], "initialize");
    assert_eq!(
        initialize["params"]["capabilities"]["experimentalApi"],
        true
    );
    peer.send(json!({"id": initialize["id"], "result": {}}))
        .await
        .unwrap();
    assert_eq!(peer.read().await.unwrap()["method"], "initialized");
    let start = peer.read().await.unwrap();
    assert_eq!(start["method"], "account/login/start");
    assert_eq!(start["params"]["type"], kind);
    start
}

#[tokio::test]
async fn device_sign_in_confirms_the_matching_login_even_if_completion_arrives_first() {
    let (mut client, mut peer) = pair();
    let flow = flow(LoginOwner::Web("alice".into()));
    let server = async {
        let start = init(&mut peer, "chatgptDeviceCode").await;
        for (id, success) in [("unrelated", false), ("app-server-id", true)] {
            peer.send(
                json!({"method": LOGIN_COMPLETE, "params": {"loginId": id, "success": success}}),
            )
            .await
            .unwrap();
        }
        peer.send(json!({"id": start["id"], "result": {
            "type":"chatgptDeviceCode","loginId":"app-server-id",
            "verificationUrl":"https://auth.openai.com/codex/device", "userCode":"ABCD-EFGH"
        }}))
        .await
        .unwrap();
        let read = peer.read().await.unwrap();
        assert_eq!(read["method"], "account/read");
        assert_eq!(read["params"]["refreshToken"], false);
        peer.send(json!({"id": read["id"], "result": {"account": {"type": "chatgpt"}}}))
            .await
            .unwrap();
    };
    let (state, ()) = timeout(Duration::from_secs(2), async {
        tokio::join!(run_login(&flow, &mut client), server)
    })
    .await
    .unwrap();
    assert!(matches!(state, LoginState::Succeeded));
    assert_eq!(
        serde_json::to_value(&*flow.state.borrow()).unwrap(),
        json!({
            "status":"authorize", "url":"https://auth.openai.com/codex/device", "userCode":"ABCD-EFGH"
        })
    );
}

#[tokio::test]
async fn cancel_uses_cli_login_id_and_does_not_verify_account() {
    let (mut client, mut peer) = pair();
    let flow = flow(LoginOwner::Web("alice".into()));
    let mut observer = flow.state.subscribe();
    let server = async {
        let start = init(&mut peer, "chatgptDeviceCode").await;
        peer.send(json!({"id": start["id"], "result": {
            "type":"chatgptDeviceCode","loginId":"cli", "verificationUrl":"https://auth.openai.com/codex/device", "userCode":"ABCD"
        }})).await.unwrap();
        observer.changed().await.unwrap();
        flow.cancel.notify_one();
        let cancel = peer.read().await.unwrap();
        assert_eq!(cancel["method"], "account/login/cancel");
        assert_eq!(cancel["params"]["loginId"], "cli");
        peer.send(json!({"id": cancel["id"], "result": {"status":"canceled"}}))
            .await
            .unwrap();
    };
    let (state, ()) = timeout(Duration::from_secs(2), async {
        tokio::join!(run_login(&flow, &mut client), server)
    })
    .await
    .unwrap();
    assert!(matches!(state, LoginState::Canceled));
}

#[test]
fn local_url_is_official_and_device_code_is_only_accepted_for_device_flow() {
    for url in [
        "http://auth.openai.com/login",
        "https://auth.openai.com.evil.example/",
        "https://auth.openai.com@evil.example/",
        "javascript:alert(1)",
    ] {
        assert!(challenge(&json!({"type":"chatgpt", "authUrl":url}), false).is_err());
    }
    let local = json!({"type":"chatgpt", "authUrl":"https://auth.openai.com/oauth/authorize"});
    assert!(matches!(
        challenge(&local, false),
        Ok(LoginState::Authorize {
            user_code: None,
            ..
        })
    ));
    assert!(challenge(&local, true).is_err());
}

#[test]
fn flows_are_scoped_to_their_owner_and_only_pending_flows_block_switching() {
    let alice = LoginOwner::Web("alice".into());
    let slot = Some(Arc::new(flow(alice.clone())));
    assert!(active(&slot).is_err());
    assert!(owned(&slot, &LoginOwner::Web("bob".into()), "attempt").is_err());
    assert!(owned(&slot, &alice, "other-id").is_err());
    let flow = owned(&slot, &alice, "attempt").unwrap();
    flow.state.send_replace(LoginState::Canceled);
    assert!(active(&slot).is_ok());
}

#[test]
fn start_requires_builtin_provider_and_preserves_the_config_file() {
    assert!(check_official_provider(b"[features]\n").is_ok());
    assert!(check_official_provider(b"model_provider='openai'\n").is_ok());
    assert!(check_official_provider(b"model_provider='custom'\n").is_err());
    assert!(check_official_provider(b"model_provider=[\n").is_err());
}
