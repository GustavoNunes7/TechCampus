/* TechCampus — navegação responsiva e tabelas mobile */
(() => {
  "use strict";
  const ready = (fn) => document.readyState === "loading"
    ? document.addEventListener("DOMContentLoaded", fn, { once:true }) : fn();

  ready(() => {
    const system = document.getElementById("sistemaInicio");
    const sidebar = document.getElementById("sidebar");
    const toggle = document.getElementById("sidebarToggle");
    const mobile = () => window.matchMedia("(max-width: 991.98px)").matches;

    if (system && sidebar) {
      let backdrop = system.querySelector(".tc-sidebar-backdrop");
      if (!backdrop) {
        backdrop = document.createElement("div");
        backdrop.className = "tc-sidebar-backdrop";
        backdrop.setAttribute("aria-hidden","true");
        system.appendChild(backdrop);
      }
      const close = () => {
        sidebar.classList.remove("tc-sidebar-open");
        document.body.classList.remove("tc-mobile-nav-open");
        toggle?.setAttribute("aria-expanded","false");
        toggle?.setAttribute("aria-label","Abrir menu");
      };
      const open = () => {
        sidebar.classList.add("tc-sidebar-open");
        document.body.classList.add("tc-mobile-nav-open");
        toggle?.setAttribute("aria-expanded","true");
        toggle?.setAttribute("aria-label","Fechar menu");
      };
      if (toggle) {
        toggle.setAttribute("aria-controls","sidebar");
        toggle.setAttribute("aria-expanded","false");
        toggle.setAttribute("aria-label","Abrir menu");
        /* Intercepta o toggle legado para impedir dois estados concorrentes. */
        toggle.addEventListener("click", (event) => {
          if (!mobile()) return;
          event.preventDefault();
          event.stopImmediatePropagation();
          sidebar.classList.contains("tc-sidebar-open") ? close() : open();
        }, true);
      }
      backdrop.addEventListener("click",close);
      sidebar.querySelectorAll('a[href^="#"]').forEach(link => {
        link.addEventListener("click", () => { if (mobile()) close(); });
      });
      document.addEventListener("keydown", event => {
        if (event.key === "Escape" && sidebar.classList.contains("tc-sidebar-open")) {
          close(); toggle?.focus();
        }
      });
      window.addEventListener("resize", () => {
        if (!mobile()) close();
      }, { passive:true });
    }

    /* O painel administrativo legado não possui botão de menu no HTML. */
    const adminLayout = document.querySelector(".layout");
    const adminSidebar = adminLayout?.querySelector(".sidebar");
    const adminContent = adminLayout?.querySelector(".conteudo");
    if (adminLayout && adminSidebar && adminContent) {
      let button = adminContent.querySelector(".tc-admin-menu-toggle");
      if (!button) {
        button = document.createElement("button");
        button.type = "button";
        button.className = "tc-admin-menu-toggle";
        button.innerHTML = '<i class="bi bi-list" aria-hidden="true"></i>';
        button.setAttribute("aria-label","Abrir menu");
        button.setAttribute("aria-expanded","false");
        adminContent.prepend(button);
      }
      let shade = document.querySelector(".tc-admin-backdrop");
      if (!shade) {
        shade = document.createElement("div");
        shade.className = "tc-admin-backdrop";
        document.body.appendChild(shade);
      }
      const closeAdmin = () => {
        adminSidebar.classList.remove("tc-sidebar-open");
        document.body.classList.remove("tc-mobile-nav-open");
        button.setAttribute("aria-expanded","false");
        button.setAttribute("aria-label","Abrir menu");
      };
      const openAdmin = () => {
        adminSidebar.classList.add("tc-sidebar-open");
        document.body.classList.add("tc-mobile-nav-open");
        button.setAttribute("aria-expanded","true");
        button.setAttribute("aria-label","Fechar menu");
      };
      button.addEventListener("click", () => adminSidebar.classList.contains("tc-sidebar-open") ? closeAdmin() : openAdmin());
      shade.addEventListener("click",closeAdmin);
      adminSidebar.querySelectorAll('a[href^="#"]').forEach(a => a.addEventListener("click",closeAdmin));
      document.addEventListener("keydown",e => { if(e.key==="Escape") closeAdmin(); });
      window.addEventListener("resize",() => { if(window.innerWidth>767) closeAdmin(); },{passive:true});
    }

    /* Envolve tabelas que ainda não tenham um wrapper rolável. */
    const tables = document.querySelectorAll("#sistemaInicio .main-content table, .admin-layout table");
    tables.forEach(table => {
      if (table.closest(".table-responsive,.table-wrap,.table-wrapper,.tc-responsive-table")) return;
      const wrapper = document.createElement("div");
      wrapper.className = "tc-responsive-table";
      wrapper.setAttribute("role","region");
      wrapper.setAttribute("aria-label","Tabela com rolagem horizontal");
      wrapper.setAttribute("tabindex","0");
      table.parentNode.insertBefore(wrapper,table);
      wrapper.appendChild(table);
    });
  });
})();
