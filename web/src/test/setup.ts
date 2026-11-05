import { configure } from "@testing-library/react";

// findBy*/waitFor têm 1 s por padrão e estouram quando a suíte roda em paralelo.
configure({ asyncUtilTimeout: 5000 });
