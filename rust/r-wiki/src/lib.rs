//! Query service for Wiki. A request via another app never inherits a wiki
//! session, even if the original host has a valid login.
#[psibase::service(name = "wiki+1", query = "Query")]
#[allow(non_snake_case)]
mod service {
    use psibase::services::http_server;
    use psibase::*;

    use wiki::read::Query;

    #[action]
    #[allow(unused_variables)]
    fn serveSys(
        request: HttpRequest,
        socket: Option<i32>,
        user: Option<AccountNumber>,
    ) -> Option<HttpReply> {
        assert_eq!(
            get_sender(),
            http_server::SERVICE,
            "Only http-server may serve Wiki"
        );
        let root = http_server::Wrapper::call().rootHost(request.host.clone());
        let direct = !request.headers.iter().any(|h| h.matches("X-Psibase-Via"))
            && request
                .host
                .eq_ignore_ascii_case(&format!("wiki.{}", root.to_string_lossy()));
        let user = user
            .filter(|u| direct && u.value != 0)
            .and_then(wiki::principal)
            .unwrap_or_default();
        let db = wiki::Db::open(KvMode::Read);
        let query = Query {
            user: &user,
            db: &db,
        };
        serve_pql(&request, &query).or_else(|| psibase::serve_site(&request, "site"))
    }
}
